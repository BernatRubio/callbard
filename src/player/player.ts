import { applyGain, FRAME_MS, type Decoder } from "../audio/pipeline.js";
import type { ResolvedTrack } from "../audio/youtube.js";
import { RoomCall, type SingleUseCall } from "../call/roomCall.js";
import type { Logger } from "../shared/logger.js";
import { HELP_TEXT, type Command } from "./commands.js";
import { describeTrack, formatDuration, Queue, type Track } from "./queue.js";

export interface PlayerDeps {
  /** Opens the room's call for one join; the player opens a new one each time it joins. */
  openCall(): SingleUseCall;
  /** Turns a YouTube URL or search text into tracks. */
  resolveTracks(query: string): Promise<ResolvedTrack[]>;
  startDecoder(url: string): Decoder;
  /** Posts an announcement: a message the player sends on its own, not as a reply to a command. */
  announce(text: string): void;
  idleTimeoutMs: number;
  defaultVolume: number;
  log: Logger;
}

/** Start decoding the next track this long before the current one ends. */
const PREFETCH_LEAD_MS = 20_000;

/** After this many tracks in a row that didn't play at all, YouTube is probably blocking the bot: give up. */
const MAX_FAILED_IN_A_ROW = 3;

/**
 * Playback for one room. It carries out the room's commands and words their replies, and runs the
 * queue, the decode→call pump, pause/volume, and when to leave the call.
 * The bot leaves after `idleTimeoutMs` with nothing playing, or with nobody else in the call.
 */
export class Player {
  private readonly queue = new Queue();
  /** 0–100. */
  private volume: number;

  private readonly call: RoomCall;
  /** Aborted by stop(), so that commands still starting give up; see unlessStopped(). */
  private stopController = new AbortController();
  /** Commands still starting: looking up songs or joining the call. */
  private starting = 0;
  /**
   * Settles once the latest !play or !playnext has queued its tracks or failed. They take turns, so songs
   * queue in the order asked for.
   */
  private lastPlay: Promise<unknown> = Promise.resolve();
  private looping = false;
  /** Set while paused; resolving it lets the pump go on. */
  private paused: PromiseWithResolvers<void> | undefined;
  private trackAbort: AbortController | undefined;
  private prefetched: { track: Track; decoder: Decoder } | undefined;
  private positionMs = 0;
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: PlayerDeps) {
    this.volume = deps.defaultVolume;
    this.call = new RoomCall(() => deps.openCall());
    this.call.on("members", () => this.updateIdleTimer());
    this.call.on("lost", (err) => {
      this.deps.log.error({ err }, "call failed");
      this.deps.announce("Lost the connection to the call.");
      this.resetPlayback();
    });
  }

  /** Carries out a command and returns the reply, if any. */
  async run(command: Command, sender: string): Promise<string | undefined> {
    switch (command.name) {
      case "play":
      case "playnext":
        return this.unlessStopped((stopped) => {
          const next = command.name === "playnext";
          const play = this.lastPlay.then(() => this.play(command.query, sender, stopped, { next }));
          this.lastPlay = play.catch(() => {});
          return play;
        });
      case "join":
        return this.joinCommand();
      case "skip":
        return this.skip();
      case "stop":
        return this.stopCommand();
      case "pause":
        return this.pause();
      case "resume":
        return this.resume();
      case "np":
        return this.nowPlaying();
      case "queue":
        return this.listQueue();
      case "remove":
        return this.remove(command.position);
      case "clear":
        return this.clear();
      case "volume":
        return this.showOrSetVolume(command.level);
      case "help":
        return HELP_TEXT;
    }
  }

  /** Stops playback, clears the queue and leaves the call, cancelling commands that are still starting. */
  async stop(): Promise<void> {
    this.stopController.abort();
    this.stopController = new AbortController();
    this.lastPlay = Promise.resolve(); // a later !play needn't wait for a cancelled one
    this.resetPlayback();
    await this.call.leave();
  }

  private get state(): "idle" | "playing" | "paused" {
    if (!this.queue.current) return "idle";
    return this.paused ? "paused" : "playing";
  }

  /**
   * Runs a command that takes a while to start. A !stop sent meanwhile wins over it: the command then gives
   * up without a reply, even if it failed, and the !stop's reply says what happened.
   */
  private async unlessStopped(
    start: (stopped: AbortSignal) => Promise<string | undefined>,
  ): Promise<string | undefined> {
    const stopped = this.stopController.signal;
    this.starting++;
    try {
      const reply = await start(stopped);
      return stopped.aborted ? undefined : reply;
    } catch (err) {
      if (stopped.aborted) return undefined;
      throw err;
    } finally {
      this.starting--;
    }
  }

  /** Resolves a !play query and queues its tracks, at the front with `next`, joining the call if needed. */
  private async play(
    query: string,
    requestedBy: string,
    stopped: AbortSignal,
    { next = false } = {},
  ): Promise<string | undefined> {
    if (stopped.aborted) return undefined;
    const resolved = await this.deps.resolveTracks(query);
    if (stopped.aborted) return undefined;
    if (resolved.length === 0) return `No results for "${query}".`;
    await this.join();
    if (stopped.aborted) return undefined;
    const tracks = resolved.map((t) => ({ ...t, requestedBy }));
    const position = this.queue.add(tracks, { next });
    if (!this.looping) void this.runLoop();
    if (tracks.length > 1) return `Queued ${tracks.length} songs${next ? " to play next" : ""}.`;
    // If it started right away, the "Now playing" announcement says it all.
    return this.queue.current === tracks[0] ? undefined : `Queued ${describeTrack(tracks[0]!)} at position ${position}.`;
  }

  /** Joins the room's call if not already in it. */
  private async join(): Promise<void> {
    await this.call.join();
    this.updateIdleTimer();
  }

  /** Clears the queue and ends the current track. */
  private resetPlayback(): void {
    this.queue.reset();
    this.endTrack();
    this.dropPrefetch();
    this.clearIdleTimer();
  }

  private joinCommand(): string | Promise<string | undefined> {
    if (this.call.state === "in") return "I'm already in the call.";
    return this.unlessStopped(async () => {
      await this.join();
      return "Joined the call. Use !play to start the music.";
    });
  }

  private async stopCommand(): Promise<string> {
    const inCall = this.call.state !== "out";
    const starting = this.starting > 0;
    await this.stop();
    if (inCall) return "Stopped and left the call.";
    return starting ? "Stopped." : "I'm not in the call.";
  }

  private skip(): string {
    const current = this.queue.current;
    if (!current) return "Nothing is playing.";
    this.endTrack();
    return `Skipped ${current.title}.`;
  }

  private pause(): string {
    if (this.state !== "playing") return "Nothing is playing.";
    this.paused = Promise.withResolvers();
    this.updateIdleTimer();
    return "Paused.";
  }

  private resume(): string {
    if (this.state !== "paused") return "Nothing is paused.";
    this.unpause();
    this.updateIdleTimer();
    return "Resumed.";
  }

  private nowPlaying(): string {
    const track = this.queue.current;
    if (!track) return "Nothing is playing.";
    const elapsed = formatDuration(this.positionMs / 1000);
    const total = track.live ? ", live" : track.durationSec ? ` / ${formatDuration(track.durationSec)}` : "";
    const paused = this.paused ? " (paused)" : "";
    return `Now playing: ${track.title} [${elapsed}${total}]${paused}\nRequested by ${track.requestedBy}`;
  }

  private listQueue(): string {
    const current = this.queue.current;
    const header = current ? `Now playing: ${describeTrack(current)}\n\nUp next:\n` : "";
    return header + this.queue.format();
  }

  private remove(position: number): string {
    const removed = this.queue.remove(position);
    if (removed) return `Removed ${removed.title}.`;
    return `There is no song at position ${position}. The queue has ${this.queue.upcoming.length}.`;
  }

  private clear(): string {
    const n = this.queue.clear();
    return n ? `Cleared ${n} song${n === 1 ? "" : "s"} from the queue.` : "The queue is already empty.";
  }

  private showOrSetVolume(level: number | undefined): string {
    if (level === undefined) return `Volume: ${this.volume}`;
    this.volume = level;
    return `Volume set to ${level}.`;
  }

  private async runLoop(): Promise<void> {
    this.looping = true;
    this.updateIdleTimer();
    let failedInARow = 0;
    try {
      while (this.call.state === "in") {
        const track = this.queue.next();
        if (!track) break;
        failedInARow = (await this.playTrack(track)) ? 0 : failedInARow + 1;
        if (failedInARow < MAX_FAILED_IN_A_ROW) continue;
        const n = this.queue.clear();
        if (n) this.deps.announce(`${failedInARow} songs in a row couldn't be played, so I cleared the rest of the queue (${n}).`);
      }
    } finally {
      this.looping = false;
      this.dropPrefetch();
      this.updateIdleTimer();
    }
  }

  /** Plays a track to its end, or until it is skipped. Returns false if it failed before any of it played. */
  private async playTrack(track: Track): Promise<boolean> {
    const abort = new AbortController();
    this.trackAbort = abort;
    this.positionMs = 0;
    const liveHint = track.live ? ". It doesn't end by itself: use !skip to move on." : "";
    this.deps.announce(`Now playing: ${describeTrack(track)}${liveHint}`);
    const decoder = this.takeDecoder(track);
    abort.signal.addEventListener("abort", () => decoder.stop(), { once: true });
    try {
      for await (const frame of decoder.frames) {
        // While paused, stop reading: backpressure then holds ffmpeg and yt-dlp too.
        await this.paused?.promise;
        if (abort.signal.aborted) break;
        applyGain(frame, (this.volume / 100) ** 2); // squared, because loudness is perceived roughly logarithmically
        await this.call.sendFrame(frame);
        this.positionMs += FRAME_MS;
        this.maybePrefetch(track);
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        this.deps.log.warn({ err, url: track.url }, "track failed");
        this.deps.announce(`Couldn't play ${track.title}: ${err instanceof Error ? err.message : String(err)}`);
        return this.positionMs > 0;
      }
    } finally {
      decoder.stop();
      if (this.trackAbort === abort) this.trackAbort = undefined;
    }
    return true;
  }

  /** Ends the current track right away, even if paused. */
  private endTrack(): void {
    this.call.dropBufferedAudio();
    this.unpause();
    this.trackAbort?.abort();
  }

  private unpause(): void {
    this.paused?.resolve();
    this.paused = undefined;
  }

  /** Uses the prefetched decoder if it is for this track; otherwise starts one. */
  private takeDecoder(track: Track): Decoder {
    const prefetched = this.prefetched;
    this.prefetched = undefined;
    if (prefetched?.track === track) return prefetched.decoder;
    prefetched?.decoder.stop();
    return this.deps.startDecoder(track.url);
  }

  /**
   * yt-dlp takes several seconds to start streaming, so start the next track's decoder shortly
   * before the current one ends. Not earlier: an idle YouTube connection may be dropped.
   * It follows the queue: once the next track changes (!playnext, !remove, !clear), a decoder
   * already started for the old one is stopped and the new one's is started.
   */
  private maybePrefetch(current: Track): void {
    const next = this.queue.upcoming[0];
    if (this.prefetched?.track === next) return;
    this.dropPrefetch();
    if (!next || !current.durationSec) return;
    if (this.positionMs < current.durationSec * 1000 - PREFETCH_LEAD_MS) return;
    this.prefetched = { track: next, decoder: this.deps.startDecoder(next.url) };
  }

  private dropPrefetch(): void {
    this.prefetched?.decoder.stop();
    this.prefetched = undefined;
  }

  private updateIdleTimer(): void {
    const busy = this.looping && !this.paused;
    const shouldLeave = this.call.state === "in" && (!busy || this.call.otherMemberCount() === 0);
    if (!shouldLeave) {
      this.clearIdleTimer();
    } else if (!this.idleTimer) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = undefined;
        const reason = this.call.otherMemberCount() === 0 ? "nobody else is in the call" : "nothing is playing";
        this.deps.announce(`Leaving the call because ${reason}.`);
        this.resetPlayback();
        void this.call.leave();
      }, this.deps.idleTimeoutMs);
      this.idleTimer.unref();
    }
  }

  private clearIdleTimer(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
}
