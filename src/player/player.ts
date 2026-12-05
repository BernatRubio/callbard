import { PauseGate, pumpPcm, volumeToGain, type Decoder } from "../audio/pipeline.js";
import type { Logger } from "../logger.js";
import { describeTrack, formatDuration, Queue, type Track } from "./queue.js";

/** Where PCM frames go: the LiveKit AudioSource, in production. */
export interface AudioSink {
  captureFrame(frame: Int16Array): Promise<void>;
  /** Drops audio that is buffered but not yet sent. */
  clearQueue(): void;
  close(): Promise<void>;
}

/** The bot's presence in a room's call, as the player sees it. */
export interface CallConnection {
  readonly sink: AudioSink;
  /** The number of call members other than the bot changed. */
  on(event: "members", listener: (others: number) => void): unknown;
  /** The call broke and can't recover. */
  on(event: "error", listener: (err: unknown) => void): unknown;
  join(): Promise<void>;
  leave(): Promise<void>;
  otherMemberCount(): number;
}

export interface PlayerDeps {
  openCall(): CallConnection;
  startDecoder(url: string): Decoder;
  notify(text: string): void;
  idleTimeoutMs: number;
  defaultVolume: number;
  log: Logger;
}

export type PlayerState = "idle" | "playing" | "paused";

const FRAME_MS = 10;
/** Start decoding the next track this long before the current one ends. */
const PREFETCH_LEAD_MS = 20_000;

/**
 * Playback for one room: the queue, the decode→call pump, pause/volume, and when to leave the call.
 * The bot leaves after `idleTimeoutMs` with nothing playing, or with nobody else in the call.
 */
export class Player {
  readonly queue = new Queue();
  volume: number;

  private readonly gate = new PauseGate();
  private call: CallConnection | undefined;
  private joining: Promise<void> | undefined;
  private looping = false;
  private trackAbort: AbortController | undefined;
  private prefetched: { track: Track; decoder: Decoder } | undefined;
  private positionMs = 0;
  private othersInCall = 0;
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: PlayerDeps) {
    this.volume = deps.defaultVolume;
  }

  get state(): PlayerState {
    if (!this.queue.current) return "idle";
    return this.gate.paused ? "paused" : "playing";
  }

  get inCall(): boolean {
    return this.call !== undefined;
  }

  /** Joins the room's call if not already in it. */
  async join(): Promise<void> {
    if (this.call) return;
    this.joining ??= this.openAndJoin().finally(() => (this.joining = undefined));
    await this.joining;
  }

  private async openAndJoin(): Promise<void> {
    const call = this.deps.openCall();
    call.on("members", (others) => {
      if (this.call !== call) return;
      this.othersInCall = others;
      this.updateIdleTimer();
    });
    call.on("error", (err) => {
      if (this.call !== call) return;
      this.deps.log.error({ err }, "call failed");
      this.deps.notify("Lost the connection to the call.");
      void this.stop();
    });
    try {
      await call.join();
    } catch (err) {
      await call.sink.close().catch(() => {});
      throw err;
    }
    this.call = call;
    this.othersInCall = call.otherMemberCount();
    this.updateIdleTimer();
  }

  /** Adds tracks, joins the call and starts playing if idle. Returns the queue position of the first track. */
  async enqueue(tracks: readonly Track[]): Promise<number> {
    await this.join();
    const position = this.queue.add(tracks);
    if (!this.looping) void this.runLoop();
    return position;
  }

  skip(): Track | undefined {
    const current = this.queue.current;
    if (!current) return undefined;
    this.call?.sink.clearQueue();
    this.gate.resume();
    this.trackAbort?.abort();
    return current;
  }

  pause(): boolean {
    if (this.state !== "playing") return false;
    this.gate.pause();
    this.updateIdleTimer();
    return true;
  }

  resume(): boolean {
    if (this.state !== "paused") return false;
    this.gate.resume();
    this.updateIdleTimer();
    return true;
  }

  setVolume(level: number): void {
    this.volume = Math.min(100, Math.max(0, level));
  }

  /** Stops playback, clears the queue and leaves the call. */
  async stop(): Promise<void> {
    this.queue.reset();
    this.trackAbort?.abort();
    this.dropPrefetch();
    this.gate.resume();
    const call = this.call;
    this.call = undefined;
    this.clearIdleTimer();
    if (!call) return;
    call.sink.clearQueue();
    await call.leave().catch((err: unknown) => this.deps.log.warn({ err }, "error leaving call"));
    await call.sink.close().catch(() => {});
  }

  nowPlaying(): string {
    const track = this.queue.current;
    if (!track) return "Nothing is playing.";
    const elapsed = formatDuration(this.positionMs / 1000);
    const total = track.durationSec ? ` / ${formatDuration(track.durationSec)}` : "";
    const paused = this.gate.paused ? " (paused)" : "";
    return `Now playing: ${track.title} [${elapsed}${total}]${paused}\nRequested by ${track.requestedBy}`;
  }

  private async runLoop(): Promise<void> {
    this.looping = true;
    this.clearIdleTimer();
    try {
      while (this.call) {
        const track = this.queue.next();
        if (!track) break;
        await this.play(track, this.call);
      }
    } finally {
      this.looping = false;
      this.dropPrefetch();
      this.updateIdleTimer();
    }
  }

  private async play(track: Track, call: CallConnection): Promise<void> {
    const abort = new AbortController();
    this.trackAbort = abort;
    this.positionMs = 0;
    this.deps.notify(`Now playing: ${describeTrack(track)}`);
    const decoder = this.takeDecoder(track);
    abort.signal.addEventListener("abort", () => decoder.stop(), { once: true });
    try {
      await pumpPcm(decoder.pcm, {
        sink: async (frame) => {
          await call.sink.captureFrame(frame);
          this.positionMs += FRAME_MS;
          this.maybePrefetch(track);
        },
        gain: () => volumeToGain(this.volume),
        gate: this.gate,
        signal: abort.signal,
      });
      if (!abort.signal.aborted) await decoder.finished;
    } catch (err) {
      if (!abort.signal.aborted) {
        this.deps.log.warn({ err, url: track.url }, "track failed");
        this.deps.notify(`Couldn't play ${track.title}: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      decoder.stop();
      if (this.trackAbort === abort) this.trackAbort = undefined;
    }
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
    const busy = this.looping && !this.gate.paused;
    const shouldLeave = this.call !== undefined && (!busy || this.othersInCall === 0);
    if (!shouldLeave) {
      this.clearIdleTimer();
    } else if (!this.idleTimer) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = undefined;
        const reason = this.othersInCall === 0 ? "nobody else is in the call" : "nothing is playing";
        this.deps.notify(`Leaving the call because ${reason}.`);
        void this.stop();
      }, this.deps.idleTimeoutMs);
      this.idleTimer.unref();
    }
  }

  private clearIdleTimer(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
}
