import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyGain, CHANNELS, SAMPLES_PER_CHANNEL, startDecoder, toFrames, type Decoder } from "./pipeline.js";

const FRAME_SAMPLES = SAMPLES_PER_CHANNEL * CHANNELS;
const FRAME_BYTES = FRAME_SAMPLES * 2;

/** PCM bytes whose sample i has value (start + i) % 30000. */
function pcm(samples: number, start = 0): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE((start + i) % 30000, i * 2);
  return buf;
}

describe("toFrames", () => {
  it("emits whole 10 ms frames across uneven chunks, then the rest padded with silence", async () => {
    const all = pcm(FRAME_SAMPLES * 3 + 10);
    async function* chunks() {
      let offset = 0;
      for (const size of [7, 1001, 1, 2501, all.length]) {
        const chunk = all.subarray(offset, offset + size);
        offset += chunk.length;
        yield Buffer.from(chunk);
      }
    }
    const frames: Int16Array[] = [];
    for await (const frame of toFrames(chunks())) frames.push(frame);

    expect(frames).toHaveLength(4);
    for (const [f, frame] of frames.entries()) {
      expect(frame.length).toBe(FRAME_SAMPLES);
      expect(frame.byteOffset).toBe(0);
      expect(frame.buffer.byteLength).toBe(FRAME_BYTES);
      expect(frame[0]).toBe(f * FRAME_SAMPLES);
    }
    expect(frames[2]![FRAME_SAMPLES - 1]).toBe(3 * FRAME_SAMPLES - 1);
    expect(frames[3]![9]).toBe(3 * FRAME_SAMPLES + 9);
    expect(frames[3]![10]).toBe(0); // silence
  });
});

describe("applyGain", () => {
  it("scales samples and rounds", () => {
    const frame = new Int16Array([1000, -1000, 32767, -32768]);
    applyGain(frame, 0.5);
    expect([...frame]).toEqual([500, -500, 16384, -16384]);
  });
});

describe("startDecoder", () => {
  /** Stand-ins for yt-dlp and ffmpeg: shell scripts that ignore their arguments. */
  const scripts = {
    /** Downloads two and a half frames. */
    ytdlp: `head -c ${FRAME_BYTES * 2 + FRAME_BYTES / 2} /dev/zero`,
    ytdlpUnavailable: `echo "WARNING: slow" >&2; echo "ERROR: [youtube] abc: Video unavailable" >&2; exit 1`,
    /** Starts downloading a moment later, more than a pipe holds. */
    ytdlpLong: "sleep 0.2; head -c 2000000 /dev/zero",
    /** Never sends anything. */
    ytdlpStuck: "exec sleep 30",
    /**
     * Never sends anything, from a child process that holds its output open, as the standalone yt-dlp
     * does: it is a PyInstaller bootloader running Python in a child. Records the child's pid.
     */
    ytdlpWithChild: 'sleep 30 & echo $! > "$(dirname "$0")/child.pid"; wait',
    /** Passes the audio through unchanged. */
    ffmpeg: "exec cat",
    /** Fails without reading its input, as when it has no decoder for the format. */
    ffmpegNoDecoder: `echo "Decoder (codec opus) not found for input stream #0:0" >&2; exit 1`,
    ffmpegInvalid: `cat > /dev/null; echo "pipe:0: Invalid data found when processing input" >&2; exit 1`,
  };
  let dir: string;
  const path = (name: keyof typeof scripts) => join(dir, name);

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "callbard-decoder-"));
    for (const [name, body] of Object.entries(scripts)) {
      await writeFile(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  async function readAll(decoder: Decoder): Promise<Int16Array[]> {
    const frames: Int16Array[] = [];
    for await (const frame of decoder.frames) frames.push(frame);
    return frames;
  }

  it("hands out the track as 10 ms frames, padding the last one", async () => {
    const frames = await readAll(startDecoder("https://yt/a", path("ytdlp"), path("ffmpeg")));

    expect(frames).toHaveLength(3);
    for (const frame of frames) expect(frame.length).toBe(FRAME_SAMPLES);
  });

  it("throws yt-dlp's error once the frames run out", async () => {
    const decoder = startDecoder("https://yt/a", path("ytdlpUnavailable"), path("ffmpeg"));

    await expect(readAll(decoder)).rejects.toThrow("yt-dlp failed: [youtube] abc: Video unavailable");
  });

  it("throws ffmpeg's error once the frames run out", async () => {
    const decoder = startDecoder("https://yt/a", path("ytdlp"), path("ffmpegInvalid"));

    await expect(readAll(decoder)).rejects.toThrow("ffmpeg failed: pipe:0: Invalid data found when processing input");
  });

  it("throws ffmpeg's error when ffmpeg fails before yt-dlp has sent everything", async () => {
    const decoder = startDecoder("https://yt/a", path("ytdlpLong"), path("ffmpegNoDecoder"));

    await expect(readAll(decoder)).rejects.toThrow(
      "ffmpeg failed: Decoder (codec opus) not found for input stream #0:0",
    );
  });

  it("says when ffmpeg can't be run, even while yt-dlp is sending", async () => {
    const decoder = startDecoder("https://yt/a", path("ytdlpLong"), join(dir, "missing"));

    await expect(readAll(decoder)).rejects.toThrow(/^could not run ffmpeg: .*ENOENT/);
  });

  it("says when yt-dlp can't be run", async () => {
    const decoder = startDecoder("https://yt/a", join(dir, "missing"), path("ffmpeg"));

    await expect(readAll(decoder)).rejects.toThrow(/^could not run yt-dlp: .*ENOENT/);
  });

  it("ends quietly when stopped while waiting for audio", async () => {
    const decoder = startDecoder("https://yt/a", path("ytdlpStuck"), path("ffmpeg"));
    const frames = readAll(decoder);

    decoder.stop();

    await expect(frames).resolves.toEqual([]);
  });

  describe("when yt-dlp runs in a child process", () => {
    async function childPid(): Promise<number> {
      for (;;) {
        const text = await readFile(join(dir, "child.pid"), "utf8").catch(() => "");
        if (text.trim()) return Number(text);
        await new Promise((r) => setTimeout(r, 10));
      }
    }

    function isRunning(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    beforeEach(() => rm(join(dir, "child.pid"), { force: true }));

    it("ends quietly when stopped while the child is still running", async () => {
      const decoder = startDecoder("https://yt/a", path("ytdlpWithChild"), path("ffmpeg"));
      const frames = readAll(decoder);
      await childPid();

      decoder.stop();

      await expect(frames).resolves.toEqual([]);
    });

    it("kills the child when stopped", async () => {
      const decoder = startDecoder("https://yt/a", path("ytdlpWithChild"), path("ffmpeg"));
      const pid = await childPid();

      decoder.stop();

      await expect.poll(() => isRunning(pid)).toBe(false);
    });
  });

  it("doesn't reject when it fails without being read", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      startDecoder("https://yt/a", path("ytdlpUnavailable"), path("ffmpeg"));
      await new Promise((r) => setTimeout(r, 200));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
