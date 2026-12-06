import { describe, expect, it } from "vitest";
import { applyGain, CHANNELS, FRAME_BYTES, lastErrorLine, SAMPLES_PER_CHANNEL, toFrames } from "./pipeline.js";

const FRAME_SAMPLES = SAMPLES_PER_CHANNEL * CHANNELS;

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

describe("lastErrorLine", () => {
  it("prefers ERROR lines, else the last line", () => {
    expect(lastErrorLine("a\nERROR: boom\nb\n")).toBe("boom");
    expect(lastErrorLine("x\npipe:0: Invalid data\n")).toBe("pipe:0: Invalid data");
    expect(lastErrorLine("")).toBe("");
  });
});
