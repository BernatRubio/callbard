import { applyGain, FRAME_MS, toFrames, type Decoder } from "../audio/pipeline.js";
import type { ResolvedTrack } from "../audio/youtube.js";
import type { Logger } from "../logger.js";
import { HELP_TEXT, type Command } from "./commands.js";
import { describeTrack, formatDuration, Queue, type Track } from "./queue.js";

/** The bot's presence in a room's call, as the player sees it. */
export interface CallConnection {
  /** The call members changed. */
  on(event: "members", listener: () => void): unknown;
  /** The call broke and can't recover. */
  on(event: "error", listener: (err: unknown) => void): unknown;
  /** Joins the call. If that fails, it cleans up after itself. */
  join(): Promise<void>;
  /** Leaves the call and releases it. Never rejects. */
  leave(): Promise<void>;
  /** The number of call members other than the bot. */
  otherMemberCount(): number;
  /** Resolves once the frame is buffered. Blocks while the buffer is full, which paces playback. */
  sendFrame(frame: Int16Array): Promise<void>;
  /** Drops audio that is buffered but not yet sent. */
  dropBufferedAudio(): void;
}

export interface PlayerDeps {
  openCall(): CallConnection;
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

/**
 * Playback for one room. It carries out the room's commands and words their replies, and runs the
 * queue, the decode→call pump, pause/volume, and when to leave the call.
 * The bot leaves after `idleTimeoutMs` with nothing playing, or with nobody else in the call.
 */
export class Player {
  private readonly queue = new Queue();
  /** 0–100. */
  private volume: number;

  private call: CallConnection | undefined;
  private joining: Promise<void> | undefined;
  /**
   * Settles once every call this player opened has left. A new call waits for it: matrix-js-sdk keeps one
   * MatrixRTC session per room, so a call still leaving would end the new call's membership.
   */
  private leaving: Promise<void> = Promise.resolve();
  /** Aborted by stop(), so that commands still starting give up; see unlessStopped(). */
  private stopController = new AbortController();
  /** Commands still starting: looking up songs or joining the call. */
  private starting = 0;
  private looping = false;
  /** Set while paused; resolving it lets the pump go on. */
  private paused: PromiseWithResolvers<void> | undefined;
  private trackAbort: AbortController | undefined;
  private prefetched: { track: Track; decoder: Decoder } | undefined;
  private positionMs = 0;
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: PlayerDeps) {
    this.volume = deps.defaultVolume;
  }

  /** Carries out a command and returns the reply, if any. */
  async run(command: Command, sender: string): Promise<string | undefined> {
    switch (command.name) {
      case "play":
        return this.unlessStopped((stopped) => this.play(command.query, sender, stopped));
      case "join":
        if (this.call) return "I'm already in the call.";
        return this.unlessStopped(async () => {
          await this.join();
          return "Joined the call. Use !play to start the music.";
        });
      case "skip": {
        const skipped = this.skip();
        return skipped ? `Skipped ${skipped.title}.` : "Nothing is playing.";
      }
      case "stop": {
        const inCall = this.call !== undefined || this.joining !== undefined;
        const starting = this.starting > 0;
        await this.stop();
        if (inCall) return "Stopped and left the call.";
        return starting ? "Stopped." : "I'm not in the call.";
      }
      case "pause":
        return this.pause() ? "Paused." : "Nothing is playing.";
      case "resume":
        return this.resume() ? "Resumed." : "Nothing is paused.";
      case "np":
        return this.nowPlaying();
      case "queue": {
        const current = this.queue.current;
        const header = current ? `Now playing: ${describeTrack(current)}\n\nUp next:\n` : "";
        return header + this.queue.format();
      }
      case "remove": {
        const removed = this.queue.remove(command.position);
        if (removed) return `Removed ${removed.title}.`;
        return `There is no song at position ${command.position}. The queue has ${this.queue.upcoming.length}.`;
      }
      case "clear": {
        const n = this.queue.clear();
        return n ? `Cleared ${n} song${n === 1 ? "" : "s"} from the queue.` : "The queue is already empty.";
      }
      case "volume":
        if (command.level === undefined) return `Volume: ${this.volume}`;
        this.volume = command.level;
        return `Volume set to ${command.level}.`;
      case "help":
        return HELP_TEXT;
    }
  }

  /** Stops playback, clears the queue and leaves the call, cancelling commands that are still starting. */
  async stop(): Promise<void> {
    this.stopController.abort();
    this.stopController = new AbortController();
    const joining = this.joining;
    this.joining = undefined;
    // A join under way sees the abort and leaves its call once it has joined.
    if (joining) this.addLeave(joining);
    this.leaveCall();
    await this.leaving;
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

  /** Resolves a !play query and queues its tracks, joining the call if needed. */
  private async play(query: string, requestedBy: string, stopped: AbortSignal): Promise<string | undefined> {
    const resolved = await this.deps.resolveTracks(query);
    if (stopped.aborted) return undefined;
    if (resolved.length === 0) return `No results for "${query}".`;
    await this.join();
    if (stopped.aborted) return undefined;
    const tracks = resolved.map((t) => ({ ...t, requestedBy }));
    const position = this.queue.add(tracks);
    if (!this.looping) void this.runLoop();
    if (tracks.length > 1) return `Queued ${tracks.length} songs.`;
    // If it started right away, the "Now playing" announcement says it all.
    return this.queue.current === tracks[0] ? undefined : `Queued ${describeTrack(tracks[0]!)} at position ${position}.`;
  }

  /** Joins the room's call if not already in it. */
  private async join(): Promise<void> {
    if (this.call) return;
    if (!this.joining) {
      const joining = this.openAndJoin(this.stopController.signal).finally(() => {
        if (this.joining === joining) this.joining = undefined;
      });
      this.joining = joining;
    }
    await this.joining;
  }

  private async openAndJoin(stopped: AbortSignal): Promise<void> {
    await this.leaving;
    if (stopped.aborted) return;
    const call = this.deps.openCall();
    call.on("members", () => {
      if (this.call === call) this.updateIdleTimer();
    });
    call.on("error", (err) => {
      if (this.call !== call) return;
      this.deps.log.error({ err }, "call failed");
      this.deps.announce("Lost the connection to the call.");
      this.leaveCall();
    });
    await call.join();
    if (stopped.aborted) {
      await call.leave();
      return;
    }
    this.call = call;
    this.updateIdleTimer();
  }

  /** Clears the queue and leaves the call, if in one. `leaving` settles once it has left. */
  private leaveCall(): void {
    this.queue.reset();
    this.endTrack();
    this.dropPrefetch();
    this.clearIdleTimer();
    const call = this.call;
    this.call = undefined;
    if (call) this.addLeave(call.leave());
  }

  private addLeave(left: Promise<unknown>): void {
    this.leaving = Promise.allSettled([this.leaving, left]).then(() => undefined);
  }

  private skip(): Track | undefined {
    const current = this.queue.current;
    if (current) this.endTrack();
    return current;
  }

  private pause(): boolean {
    if (this.state !== "playing") return false;
    this.paused = Promise.withResolvers();
    this.updateIdleTimer();
    return true;
  }

  private resume(): boolean {
    if (this.state !== "paused") return false;
    this.unpause();
    this.updateIdleTimer();
    return true;
  }

  private nowPlaying(): string {
    const track = this.queue.current;
    if (!track) return "Nothing is playing.";
    const elapsed = formatDuration(this.positionMs / 1000);
    const total = track.durationSec ? ` / ${formatDuration(track.durationSec)}` : "";
    const paused = this.paused ? " (paused)" : "";
    return `Now playing: ${track.title} [${elapsed}${total}]${paused}\nRequested by ${track.requestedBy}`;
  }

  private async runLoop(): Promise<void> {
    this.looping = true;
    this.updateIdleTimer();
    try {
      while (this.call) {
        const track = this.queue.next();
        if (!track) break;
        await this.playTrack(track, this.call);
      }
    } finally {
      this.looping = false;
      this.dropPrefetch();
      this.updateIdleTimer();
    }
  }

  private async playTrack(track: Track, call: CallConnection): Promise<void> {
    const abort = new AbortController();
    this.trackAbort = abort;
    this.positionMs = 0;
    this.deps.announce(`Now playing: ${describeTrack(track)}`);
    const decoder = this.takeDecoder(track);
    abort.signal.addEventListener("abort", () => decoder.stop(), { once: true });
    try {
      for await (const frame of toFrames(decoder.pcm)) {
        // While paused, stop reading: backpressure then holds ffmpeg and yt-dlp too.
        await this.paused?.promise;
        if (abort.signal.aborted) break;
        applyGain(frame, (this.volume / 100) ** 2); // squared, because loudness is perceived roughly logarithmically
        await call.sendFrame(frame);
        this.positionMs += FRAME_MS;
        this.maybePrefetch(track);
      }
      if (!abort.signal.aborted) await decoder.finished;
    } catch (err) {
      if (!abort.signal.aborted) {
        this.deps.log.warn({ err, url: track.url }, "track failed");
        this.deps.announce(`Couldn't play ${track.title}: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      decoder.stop();
      if (this.trackAbort === abort) this.trackAbort = undefined;
    }
  }

  /** Ends the current track right away, even if paused. */
  private endTrack(): void {
    this.call?.dropBufferedAudio();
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
    return this.startDecoder(track);
  }

  /**
   * yt-dlp takes several seconds to start streaming, so start the next track's decoder shortly
   * before the current one ends. Not earlier: an idle YouTube connection may be dropped.
   */
  private maybePrefetch(current: Track): void {
    if (this.prefetched || !current.durationSec) return;
    if (this.positionMs < current.durationSec * 1000 - PREFETCH_LEAD_MS) return;
    const next = this.queue.upcoming[0];
    if (next) this.prefetched = { track: next, decoder: this.startDecoder(next) };
  }

  private dropPrefetch(): void {
    this.prefetched?.decoder.stop();
    this.prefetched = undefined;
  }

  private startDecoder(track: Track): Decoder {
    const decoder = this.deps.startDecoder(track.url);
    // Errors are reported when the track plays; don't let an unused decoder's failure go unhandled.
    decoder.finished.catch(() => {});
    return decoder;
  }

  private updateIdleTimer(): void {
    const busy = this.looping && !this.paused;
    const shouldLeave = this.call !== undefined && (!busy || this.call.otherMemberCount() === 0);
    if (!shouldLeave) {
      this.clearIdleTimer();
    } else if (!this.idleTimer) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = undefined;
        const reason = this.call?.otherMemberCount() === 0 ? "nobody else is in the call" : "nothing is playing";
        this.deps.announce(`Leaving the call because ${reason}.`);
        this.leaveCall();
      }, this.deps.idleTimeoutMs);
      this.idleTimer.unref();
    }
  }

  private clearIdleTimer(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
}
