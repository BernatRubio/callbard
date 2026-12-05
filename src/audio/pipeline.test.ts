import { describe, expect, it } from "vitest";
import {
  applyGain,
  FRAME_BYTES,
  FrameChunker,
  lastErrorLine,
  PauseGate,
  pumpPcm,
  SAMPLES_PER_CHANNEL,
  CHANNELS,
  volumeToGain,
} from "./pipeline.js";

const FRAME_SAMPLES = SAMPLES_PER_CHANNEL * CHANNELS;

/** PCM bytes whose sample i has value (start + i) % 30000. */
function pcm(samples: number, start = 0): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE((start + i) % 30000, i * 2);
  return buf;
}

describe("FrameChunker", () => {
  it("emits whole 10 ms frames across uneven chunks, preserving sample order", () => {
    const all = pcm(FRAME_SAMPLES * 3 + 10);
    const chunker = new FrameChunker();
    const frames: Int16Array[] = [];
    let offset = 0;
    for (const size of [7, 1001, 1, 2501, all.length]) {
      const chunk = all.subarray(offset, Math.min(offset + size, all.length));
      offset += chunk.length;
      frames.push(...chunker.push(Buffer.from(chunk)));
    }
    expect(frames).toHaveLength(3);
    for (const [f, frame] of frames.entries()) {
      expect(frame.length).toBe(FRAME_SAMPLES);
      expect(frame.byteOffset).toBe(0);
      expect(frame.buffer.byteLength).toBe(FRAME_BYTES);
      expect(frame[0]).toBe(f * FRAME_SAMPLES);
      expect(frame[FRAME_SAMPLES - 1]).toBe(f * FRAME_SAMPLES + FRAME_SAMPLES - 1);
    }
    const last = chunker.flush();
    expect(last?.[0]).toBe(3 * FRAME_SAMPLES);
    expect(last?.[9]).toBe(3 * FRAME_SAMPLES + 9);
    expect(last?.[10]).toBe(0); // padded with silence
    expect(chunker.flush()).toBeUndefined();
  });
});

describe("volume", () => {
  it("maps 0–100 to a squared gain and clamps out-of-range input", () => {
    expect(volumeToGain(0)).toBe(0);
    expect(volumeToGain(50)).toBe(0.25);
    expect(volumeToGain(100)).toBe(1);
    expect(volumeToGain(150)).toBe(1);
    expect(volumeToGain(-5)).toBe(0);
  });

  it("scales samples and clamps to int16", () => {
    const frame = new Int16Array([1000, -1000, 32767, -32768]);
    applyGain(frame, 0.5);
    expect([...frame]).toEqual([500, -500, 16384, -16384]);
    const loud = new Int16Array([30000, -30000]);
    applyGain(loud, 2);
    expect([...loud]).toEqual([32767, -32768]);
  });
});

async function* chunks(...bufs: Buffer[]): AsyncGenerator<Buffer> {
  for (const b of bufs) yield b;
}

describe("pumpPcm", () => {
  it("sends every frame with the current gain applied", async () => {
    const sent: Int16Array[] = [];
    await pumpPcm(chunks(pcm(FRAME_SAMPLES), pcm(FRAME_SAMPLES + 4, FRAME_SAMPLES)), {
      sink: async (f) => void sent.push(f),
      gain: () => 0.25,
      gate: new PauseGate(),
      signal: new AbortController().signal,
    });
    expect(sent).toHaveLength(3); // two full frames + the padded remainder
    expect(sent[1]![4]).toBe(Math.round((FRAME_SAMPLES + 4) * 0.25));
  });

  it("stops sending when aborted", async () => {
    const ac = new AbortController();
    const sent: Int16Array[] = [];
    await pumpPcm(chunks(pcm(FRAME_SAMPLES * 5)), {
      sink: async (f) => {
        sent.push(f);
        if (sent.length === 2) ac.abort();
      },
      gain: () => 1,
      gate: new PauseGate(),
      signal: ac.signal,
    });
    expect(sent).toHaveLength(2);
  });

  it("holds while paused and continues on resume", async () => {
    const gate = new PauseGate();
    const sent: Int16Array[] = [];
    gate.pause();
    const done = pumpPcm(chunks(pcm(FRAME_SAMPLES * 2)), {
      sink: async (f) => void sent.push(f),
      gain: () => 1,
      gate,
      signal: new AbortController().signal,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(0);
    gate.resume();
    await done;
    expect(sent).toHaveLength(2);
  });

  it("an abort releases a paused pump", async () => {
    const gate = new PauseGate();
    const ac = new AbortController();
    gate.pause();
    const done = pumpPcm(chunks(pcm(FRAME_SAMPLES)), {
      sink: async () => {
        throw new Error("should not send");
      },
      gain: () => 1,
      gate,
      signal: ac.signal,
    });
    ac.abort();
    await expect(done).resolves.toBeUndefined();
  });
});

describe("lastErrorLine", () => {
  it("prefers ERROR lines, else the last line", () => {
    expect(lastErrorLine("a\nERROR: boom\nb\n")).toBe("boom");
    expect(lastErrorLine("x\npipe:0: Invalid data\n")).toBe("pipe:0: Invalid data");
    expect(lastErrorLine("")).toBe("");
  });
});
