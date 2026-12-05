import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { buildStreamArgs } from "./youtube.js";

export const SAMPLE_RATE = 48_000;
/** Stereo. Listeners hear mono if their client doesn't negotiate stereo Opus. */
export const CHANNELS = 2;
/** 10 ms frames, the size WebRTC works in. */
export const SAMPLES_PER_CHANNEL = SAMPLE_RATE / 100;
const BYTES_PER_SAMPLE = 2;
export const FRAME_BYTES = SAMPLES_PER_CHANNEL * CHANNELS * BYTES_PER_SAMPLE;

/**
 * Cuts a raw s16le byte stream into fixed 10 ms frames.
 * Each frame gets its own ArrayBuffer at byteOffset 0: rtc-node misreads Int16Array views into a
 * larger buffer (livekit/node-sdks#741). Int16Array is host-endian, which is little-endian on the
 * Pi 4 (arm64) and on x86/Apple silicon, matching s16le.
 */
export class FrameChunker {
  private rest: Buffer = Buffer.alloc(0);

  *push(chunk: Buffer): Generator<Int16Array> {
    const buf = this.rest.length > 0 ? Buffer.concat([this.rest, chunk]) : chunk;
    let offset = 0;
    while (buf.length - offset >= FRAME_BYTES) {
      yield toFrame(buf.subarray(offset, offset + FRAME_BYTES));
      offset += FRAME_BYTES;
    }
    this.rest = Buffer.from(buf.subarray(offset)); // copy, so we don't pin the big chunk
  }

  /** The leftover partial frame padded with silence, if any. */
  flush(): Int16Array | undefined {
    if (this.rest.length < BYTES_PER_SAMPLE * CHANNELS) return undefined;
    const padded = Buffer.alloc(FRAME_BYTES);
    this.rest.copy(padded);
    this.rest = Buffer.alloc(0);
    return toFrame(padded);
  }
}

function toFrame(bytes: Buffer): Int16Array {
  const frame = new Int16Array(SAMPLES_PER_CHANNEL * CHANNELS);
  new Uint8Array(frame.buffer).set(bytes);
  return frame;
}

/** Maps the 0–100 volume to a gain. Squared, because loudness is perceived roughly logarithmically. */
export function volumeToGain(volume: number): number {
  const v = Math.min(100, Math.max(0, volume)) / 100;
  return v * v;
}

export function applyGain(frame: Int16Array, gain: number): void {
  if (gain === 1) return;
  for (let i = 0; i < frame.length; i++) {
    const v = Math.round(frame[i]! * gain);
    frame[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }
}

/** Lets the pump stop pulling audio while paused (backpressure holds ffmpeg and yt-dlp). */
export class PauseGate {
  private waiters: (() => void)[] = [];
  private _paused = false;

  get paused(): boolean {
    return this._paused;
  }

  pause(): void {
    this._paused = true;
  }

  resume(): void {
    this._paused = false;
    for (const wake of this.waiters.splice(0)) wake();
  }

  /** Resolves when not paused or when the signal aborts. */
  wait(signal?: AbortSignal): Promise<void> {
    if (!this._paused || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        signal?.removeEventListener("abort", wake);
        resolve();
      };
      this.waiters.push(wake);
      signal?.addEventListener("abort", wake, { once: true });
    });
  }
}

export interface PumpOptions {
  sink: (frame: Int16Array) => Promise<void>;
  gain: () => number;
  gate: PauseGate;
  signal: AbortSignal;
}

/** Feeds PCM to the sink frame by frame until the stream ends or the signal aborts. */
export async function pumpPcm(pcm: AsyncIterable<Buffer>, opts: PumpOptions): Promise<void> {
  const chunker = new FrameChunker();
  const send = async (frame: Int16Array) => {
    await opts.gate.wait(opts.signal);
    if (opts.signal.aborted) return false;
    applyGain(frame, opts.gain());
    await opts.sink(frame);
    return true;
  };
  for await (const chunk of pcm) {
    for (const frame of chunker.push(chunk)) {
      if (!(await send(frame))) return;
    }
    if (opts.signal.aborted) return;
  }
  const last = chunker.flush();
  if (last) await send(last);
}

export function buildFfmpegArgs(): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    "pipe:0",
    "-vn",
    "-f",
    "s16le",
    "-acodec",
    "pcm_s16le",
    "-ac",
    String(CHANNELS),
    "-ar",
    String(SAMPLE_RATE),
    "pipe:1",
  ];
}

export interface Decoder {
  /** Raw 48 kHz stereo s16le PCM. */
  pcm: Readable;
  /** Resolves when both processes exit cleanly; rejects with a readable message otherwise. */
  finished: Promise<void>;
  stop(): void;
}

/** Runs `yt-dlp … -o - | ffmpeg … pipe:1` for one track. */
export function startDecoder(url: string, ytdlpPath: string, ffmpegPath: string): Decoder {
  const ytdlp = spawn(ytdlpPath, buildStreamArgs(url), { stdio: ["ignore", "pipe", "pipe"] });
  const ffmpeg = spawn(ffmpegPath, buildFfmpegArgs(), { stdio: ["pipe", "pipe", "pipe"] });
  let stopped = false;

  ytdlp.stdout.pipe(ffmpeg.stdin);
  // ffmpeg exiting first (or being killed) makes the pipe error; the exit codes tell the real story.
  ffmpeg.stdin.on("error", () => {});
  ytdlp.stdout.on("error", () => {});

  const ytdlpErr = tailOf(ytdlp);
  const ffmpegErr = tailOf(ffmpeg);

  const finished = Promise.all([exitOf(ytdlp), exitOf(ffmpeg)]).then(([y, f]) => {
    if (stopped) return;
    if (y.error) throw new Error(`could not run yt-dlp: ${y.error.message}`);
    if (f.error) throw new Error(`could not run ffmpeg: ${f.error.message}`);
    if (y.code !== 0) throw new Error(`yt-dlp failed: ${lastErrorLine(ytdlpErr()) || `exit code ${y.code}`}`);
    if (f.code !== 0) throw new Error(`ffmpeg failed: ${lastErrorLine(ffmpegErr()) || `exit code ${f.code}`}`);
  });

  return {
    pcm: ffmpeg.stdout,
    finished,
    stop() {
      if (stopped) return;
      stopped = true;
      ytdlp.kill("SIGKILL");
      ffmpeg.kill("SIGKILL");
    },
  };
}

function exitOf(child: ChildProcess): Promise<{ code: number | null; error?: Error }> {
  return new Promise((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    child.once("close", (code) => resolve({ code }));
  });
}

/** Keeps the last few KB of a child's stderr for error messages. */
function tailOf(child: ChildProcess, max = 4096): () => string {
  let tail = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (s: string) => {
    tail = (tail + s).slice(-max);
  });
  return () => tail;
}

export function lastErrorLine(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const error = [...lines].reverse().find((l) => l.startsWith("ERROR:"));
  return (error ?? lines.at(-1) ?? "").replace(/^ERROR:\s*/, "");
}
