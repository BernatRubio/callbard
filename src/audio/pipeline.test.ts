import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { applyGain, CHANNELS, FRAME_BYTES, SAMPLES_PER_CHANNEL, startDecoder, type Decoder } from "./pipeline.js";

const FRAME_SAMPLES = SAMPLES_PER_CHANNEL * CHANNELS;

/** Stand-ins for yt-dlp and ffmpeg; see the comments at the top of each. */
const fake = (name: string) => fileURLToPath(new URL(`./testdata/${name}.mjs`, import.meta.url));
const YTDLP = fake("yt-dlp");
const FFMPEG = fake("ffmpeg");

async function readAll(decoder: Decoder): Promise<Int16Array[]> {
  const frames: Int16Array[] = [];
  for await (const frame of decoder.frames) frames.push(frame);
  return frames;
}

describe("startDecoder", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  afterEach(() => {
    expect(unhandled).toEqual([]);
  });

  it("hands out 10 ms frames, each with its own ArrayBuffer, padding the last with silence", async () => {
    const frames = await readAll(startDecoder(`fake://pcm/${FRAME_SAMPLES * 3 + 10}`, YTDLP, FFMPEG));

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

  it("fails with yt-dlp's error", async () => {
    const decoder = startDecoder("fake://fail/Video%20unavailable", YTDLP, FFMPEG);
    await expect(readAll(decoder)).rejects.toThrow(/^yt-dlp failed: Video unavailable$/);
  });

  it("fails with ffmpeg's error", async () => {
    const decoder = startDecoder(`fake://pcm/${FRAME_SAMPLES}`, YTDLP, fake("ffmpeg-fails"));
    await expect(readAll(decoder)).rejects.toThrow(
      /^ffmpeg failed: pipe:0: Invalid data found when processing input$/,
    );
  });

  it("says when yt-dlp can't be run", async () => {
    const decoder = startDecoder(`fake://pcm/${FRAME_SAMPLES}`, "/nonexistent/yt-dlp", FFMPEG);
    await expect(readAll(decoder)).rejects.toThrow(/^could not run yt-dlp: .*ENOENT/);
  });

  it("ends quietly once stopped", async () => {
    const decoder = startDecoder("fake://endless", YTDLP, FFMPEG);
    let count = 0;
    for await (const _frame of decoder.frames) {
      if (++count === 3) decoder.stop();
    }
    expect(count).toBeGreaterThanOrEqual(3);
  });

  it("keeps the failure of a decoder nobody reads to itself", async () => {
    const unread = startDecoder("fake://fail/gone", YTDLP, FFMPEG);
    await expect(readAll(startDecoder("fake://fail/gone", YTDLP, FFMPEG))).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 200));
    unread.stop();
  });
});

describe("applyGain", () => {
  it("scales samples and rounds", () => {
    const frame = new Int16Array([1000, -1000, 32767, -32768]);
    applyGain(frame, 0.5);
    expect([...frame]).toEqual([500, -500, 16384, -16384]);
  });
});
