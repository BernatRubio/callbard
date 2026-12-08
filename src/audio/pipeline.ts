import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { buildStreamArgs, lastErrorLine } from "./youtube.js";

export const SAMPLE_RATE = 48_000;
/** Stereo. Listeners hear mono if their client doesn't negotiate stereo Opus. */
export const CHANNELS = 2;
/** WebRTC works in 10 ms frames. */
export const FRAME_MS = 10;
export const SAMPLES_PER_CHANNEL = (SAMPLE_RATE * FRAME_MS) / 1000;
const BYTES_PER_SAMPLE = 2;
const FRAME_BYTES = SAMPLES_PER_CHANNEL * CHANNELS * BYTES_PER_SAMPLE;

/**
 * Cuts a raw s16le byte stream into 10 ms frames, padding the last partial frame with silence.
 * Int16Array is host-endian, which is little-endian on arm64 and x86, matching s16le.
 * Exported for its test only; callers get frames from a Decoder.
 */
export async function* toFrames(pcm: AsyncIterable<Buffer>): AsyncGenerator<Int16Array> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of pcm) {
    const buf = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
    let offset = 0;
    for (; offset + FRAME_BYTES <= buf.length; offset += FRAME_BYTES) {
      yield toFrame(buf.subarray(offset, offset + FRAME_BYTES));
    }
    rest = Buffer.from(buf.subarray(offset)); // copy, so we don't pin the big chunk
  }
  if (rest.length >= BYTES_PER_SAMPLE * CHANNELS) yield toFrame(rest);
}

/**
 * Copies up to one frame of bytes into a new zero-filled frame, which pads a last partial frame with
 * silence. The copy also lets the chunk the bytes came from be freed, and lets the player change the
 * frame's volume in place.
 */
function toFrame(bytes: Buffer): Int16Array {
  const frame = new Int16Array(SAMPLES_PER_CHANNEL * CHANNELS);
  new Uint8Array(frame.buffer).set(bytes);
  return frame;
}

/** Scales the samples in place. A gain of at most 1 can't overflow int16. */
export function applyGain(frame: Int16Array, gain: number): void {
  if (gain === 1) return;
  for (let i = 0; i < frame.length; i++) frame[i] = Math.round(frame[i]! * gain);
}

/**
 * ffmpeg turns whatever yt-dlp downloads into raw PCM in our format.
 * Exported for the Docker image's smoke test (docker/smoke/check.mjs).
 */
export const FFMPEG_ARGS = [
  "-hide_banner", "-loglevel", "error",
  "-i", "pipe:0", "-vn",
  "-f", "s16le", "-acodec", "pcm_s16le", "-ac", String(CHANNELS), "-ar", String(SAMPLE_RATE),
  "pipe:1",
];

/** One track being decoded. Its processes start at once, so a decoder can warm up before its track plays. */
export interface Decoder {
  /**
   * The track as 10 ms frames of 48 kHz stereo audio. Ends once yt-dlp and ffmpeg exit, or throws a
   * readable message saying why they failed. Ends quietly after stop(). Read it once.
   */
  frames: AsyncIterable<Int16Array>;
  /** Kills both processes. Safe to call more than once. */
  stop(): void;
}

/** Runs `yt-dlp … -o - | ffmpeg … pipe:1` for one track. */
export function startDecoder(url: string, ytdlpPath: string, ffmpegPath: string): Decoder {
  // yt-dlp leads its own process group, so killing the group kills its children too. The standalone
  // yt-dlp is a PyInstaller bootloader that runs Python in a child, and yt-dlp starts a JS runtime for
  // YouTube's player challenges. Killing only yt-dlp's pid would leave a child running and holding its
  // output open, so yt-dlp would never close.
  const ytdlp = spawn(ytdlpPath, buildStreamArgs(url), { stdio: ["ignore", "pipe", "pipe"], detached: true });
  const ffmpeg = spawn(ffmpegPath, FFMPEG_ARGS);
  const stopped = Promise.withResolvers<void>();
  let isStopped = false;

  const killYtdlp = () => {
    if (ytdlp.pid === undefined) return; // it never started
    try {
      process.kill(-ytdlp.pid, "SIGKILL");
    } catch {
      // The whole group has exited already.
    }
  };

  ytdlp.stdout.pipe(ffmpeg.stdin);
  // ffmpeg exiting first (or being killed) makes the pipe error; the exit codes tell the real story.
  ffmpeg.stdin.on("error", () => {});
  ytdlp.stdout.on("error", () => {});
  // Once ffmpeg is gone, nothing reads yt-dlp's output: it would block on the full pipe and never exit.
  // Stop it, and report ffmpeg's outcome rather than the kill's.
  let ytdlpCut = false;
  const cutYtdlp = () => {
    if (ytdlp.exitCode !== null || ytdlp.signalCode !== null) return;
    ytdlpCut = true;
    killYtdlp();
  };
  ffmpeg.once("close", cutYtdlp);
  ffmpeg.once("error", cutYtdlp);

  const ytdlpErr = tailOf(ytdlp);
  const ffmpegErr = tailOf(ffmpeg);

  const exited = Promise.all([exitOf(ytdlp), exitOf(ffmpeg)]).then(([y, f]) => {
    if (isStopped) return;
    if (y.error) throw new Error(`could not run yt-dlp: ${y.error.message}`);
    if (f.error) throw new Error(`could not run ffmpeg: ${f.error.message}`);
    const ytdlpKilledByUs = ytdlpCut && y.signal === "SIGKILL";
    if (y.code !== 0 && !ytdlpKilledByUs) throw new Error(`yt-dlp failed: ${lastErrorLine(ytdlpErr()) || `exit code ${y.code}`}`);
    if (f.code !== 0) throw new Error(`ffmpeg failed: ${lastErrorLine(ffmpegErr()) || `exit code ${f.code}`}`);
  });
  // Once stopped, the frames end without waiting for the processes to exit.
  const finished = Promise.race([exited, stopped.promise]);
  // A failure is reported through `frames`; a decoder that is never read must not reject unhandled.
  finished.catch(() => {});

  return {
    frames: readFrames(ffmpeg.stdout, finished),
    stop() {
      if (isStopped) return;
      isStopped = true;
      stopped.resolve();
      killYtdlp();
      ffmpeg.kill("SIGKILL");
    },
  };
}

/** The PCM as frames, then the processes' failure, if any. */
async function* readFrames(pcm: Readable, finished: Promise<void>): AsyncGenerator<Int16Array> {
  yield* toFrames(pcm);
  await finished;
}

function exitOf(child: ChildProcess): Promise<{ code: number | null; signal?: NodeJS.Signals | null; error?: Error }> {
  return new Promise((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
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
