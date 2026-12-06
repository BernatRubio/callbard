import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { FRAME_BYTES, type Decoder } from "../audio/pipeline.js";
import { Player, type CallConnection } from "./player.js";
import type { Track } from "./queue.js";

const track = (title: string): Track => ({ title, url: `https://yt/${title}`, requestedBy: "@u:hs" });

class FakeCall extends EventEmitter<{ members: []; error: [unknown] }> implements CallConnection {
  private others = 1;
  joined = false;
  left = false;
  frames: Int16Array[] = [];
  async join() {
    this.joined = true;
  }
  async leave() {
    this.left = true;
  }
  otherMemberCount() {
    return this.others;
  }
  setOthers(n: number) {
    this.others = n;
    this.emit("members");
  }
  async sendFrame(frame: Int16Array) {
    this.frames.push(frame);
  }
  dropBufferedAudio() {}
}

/** A decoder whose PCM the test pushes by hand. */
class FakeDecoder implements Decoder {
  pcm = new PassThrough();
  stopped = false;
  private settle!: { resolve: () => void; reject: (e: Error) => void };
  finished = new Promise<void>((resolve, reject) => (this.settle = { resolve, reject }));
  stop() {
    this.stopped = true;
    this.pcm.end();
  }
  frames(n: number) {
    this.pcm.write(Buffer.alloc(FRAME_BYTES * n, 1));
  }
  end() {
    this.pcm.end();
    this.settle.resolve();
  }
  fail(message: string) {
    this.pcm.end();
    this.settle.reject(new Error(message));
  }
}

function setup() {
  const calls: FakeCall[] = [];
  const decoders: FakeDecoder[] = [];
  const notices: string[] = [];
  const player = new Player({
    openCall: () => {
      const c = new FakeCall();
      calls.push(c);
      return c;
    },
    startDecoder: () => {
      const d = new FakeDecoder();
      decoders.push(d);
      return d;
    },
    notify: (t) => void notices.push(t),
    idleTimeoutMs: 60_000,
    defaultVolume: 100,
    log: pino({ level: "silent" }),
  });
  return { player, calls, decoders, notices };
}

const tick = () => new Promise((r) => setImmediate(r));

describe("Player", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("joins the call on enqueue and plays tracks in order", async () => {
    const { player, calls, decoders, notices } = setup();
    expect(await player.enqueue([track("a"), track("b")])).toBe(1);
    await tick();
    expect(calls[0]!.joined).toBe(true);
    expect(player.state).toBe("playing");
    expect(player.queue.current?.title).toBe("a");

    decoders[0]!.frames(3);
    decoders[0]!.end();
    await tick();
    await tick();
    expect(calls[0]!.frames).toHaveLength(3);
    expect(player.queue.current?.title).toBe("b");
    expect(notices).toEqual(["Now playing: a", "Now playing: b"]);
  });

  it("skip() stops the current decoder and moves on", async () => {
    const { player, decoders } = setup();
    await player.enqueue([track("a"), track("b")]);
    await tick();
    expect(player.skip()?.title).toBe("a");
    await tick();
    expect(decoders[0]!.stopped).toBe(true);
    expect(player.queue.current?.title).toBe("b");
  });

  it("reports a failed track and continues with the next", async () => {
    const { player, decoders, notices } = setup();
    await player.enqueue([track("a"), track("b")]);
    await tick();
    decoders[0]!.fail("yt-dlp failed: Video unavailable");
    await tick();
    await tick();
    expect(notices).toContain("Couldn't play a: yt-dlp failed: Video unavailable");
    expect(player.queue.current?.title).toBe("b");
  });

  it("pause() holds playback and resume() continues", async () => {
    const { player, calls, decoders } = setup();
    await player.enqueue([track("a")]);
    await tick();
    expect(player.pause()).toBe(true);
    expect(player.state).toBe("paused");
    decoders[0]!.frames(2);
    await tick();
    expect(calls[0]!.frames).toHaveLength(0);
    expect(player.resume()).toBe(true);
    await tick();
    expect(calls[0]!.frames).toHaveLength(2);
    expect(player.pause()).toBe(true);
    expect(player.pause()).toBe(false);
  });

  it("skip() while paused moves on to the next track", async () => {
    const { player, calls, decoders } = setup();
    await player.enqueue([track("a"), track("b")]);
    await tick();
    player.pause();
    decoders[0]!.frames(1);
    await tick();
    expect(player.skip()?.title).toBe("a");
    await tick();
    expect(decoders[0]!.stopped).toBe(true);
    expect(player.state).toBe("playing");
    decoders[1]!.frames(1);
    await tick();
    expect(calls[0]!.frames).toHaveLength(1); // only b's frame; a's was dropped
  });

  it("applies the volume as a gain", async () => {
    const { player, calls, decoders } = setup();
    await player.enqueue([track("a")]);
    await tick();
    player.volume = 50; // gain 0.25
    decoders[0]!.pcm.write(Buffer.alloc(FRAME_BYTES, 0).fill(Buffer.from([0x00, 0x10]))); // 4096
    await tick();
    expect(calls[0]!.frames[0]![0]).toBe(1024);
  });

  it("stop() clears everything and leaves the call", async () => {
    const { player, calls, decoders } = setup();
    await player.enqueue([track("a"), track("b")]);
    await tick();
    await player.stop();
    await tick();
    expect(decoders[0]!.stopped).toBe(true);
    expect(calls[0]!.left).toBe(true);
    expect(player.state).toBe("idle");
    expect(player.queue.upcoming).toHaveLength(0);
    expect(player.inCall).toBe(false);
  });

  it("leaves after the idle timeout when the queue runs out", async () => {
    const { player, calls, decoders, notices } = setup();
    await player.enqueue([track("a")]);
    await tick();
    decoders[0]!.end();
    await tick();
    await tick();
    expect(player.state).toBe("idle");
    expect(calls[0]!.left).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls[0]!.left).toBe(true);
    expect(notices.at(-1)).toBe("Leaving the call because nothing is playing.");
  });

  it("a new track cancels the idle timer", async () => {
    const { player, calls, decoders } = setup();
    await player.enqueue([track("a")]);
    await tick();
    decoders[0]!.end();
    await tick();
    await tick();
    await vi.advanceTimersByTimeAsync(30_000);
    await player.enqueue([track("b")]);
    await tick();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls[0]!.left).toBe(false);
    expect(player.queue.current?.title).toBe("b");
  });

  it("leaves when nobody else is in the call for the idle timeout", async () => {
    const { player, calls, notices } = setup();
    await player.enqueue([track("a")]);
    await tick();
    calls[0]!.setOthers(0);
    await vi.advanceTimersByTimeAsync(59_000);
    calls[0]!.setOthers(1); // someone came back
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls[0]!.left).toBe(false);

    calls[0]!.setOthers(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls[0]!.left).toBe(true);
    expect(notices.at(-1)).toBe("Leaving the call because nobody else is in the call.");
  });

  it("leaves an empty call even when playback starts there", async () => {
    const { player, calls, notices } = setup();
    await player.join();
    calls[0]!.setOthers(0);
    await player.enqueue([track("a")]);
    await tick();
    expect(player.state).toBe("playing");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls[0]!.left).toBe(true);
    expect(notices.at(-1)).toBe("Leaving the call because nobody else is in the call.");
  });

  it("join() alone joins once and starts the idle timer", async () => {
    const { player, calls } = setup();
    await Promise.all([player.join(), player.join()]);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls[0]!.left).toBe(true);
  });

  it("prefetches the next track near the end of the current one and uses it", async () => {
    const { player, decoders } = setup();
    // 21 s track: prefetch starts once 1 s (100 frames) has played.
    await player.enqueue([{ ...track("a"), durationSec: 21 }, track("b")]);
    await tick();
    decoders[0]!.frames(99);
    await tick();
    expect(decoders).toHaveLength(1);
    decoders[0]!.frames(1);
    await tick();
    expect(decoders).toHaveLength(2); // b is warming up

    decoders[0]!.end();
    await tick();
    await tick();
    expect(player.queue.current?.title).toBe("b");
    expect(decoders).toHaveLength(2); // reused, not restarted
    expect(decoders[1]!.stopped).toBe(false);
  });

  it("discards a prefetched decoder when the next track changes", async () => {
    const { player, decoders } = setup();
    await player.enqueue([{ ...track("a"), durationSec: 1 }, track("b"), track("c")]);
    await tick();
    decoders[0]!.frames(1);
    await tick();
    expect(decoders).toHaveLength(2); // prefetching b
    player.queue.remove(1); // b removed
    decoders[0]!.end();
    await tick();
    await tick();
    expect(decoders[1]!.stopped).toBe(true);
    expect(player.queue.current?.title).toBe("c");
    expect(decoders).toHaveLength(3);
  });

  it("stop() stops a prefetched decoder", async () => {
    const { player, decoders } = setup();
    await player.enqueue([{ ...track("a"), durationSec: 1 }, track("b")]);
    await tick();
    decoders[0]!.frames(1);
    await tick();
    await player.stop();
    expect(decoders[1]!.stopped).toBe(true);
  });

  it("nowPlaying() shows the elapsed time", async () => {
    const { player, decoders } = setup();
    expect(player.nowPlaying()).toBe("Nothing is playing.");
    await player.enqueue([{ ...track("a"), durationSec: 200 }]);
    await tick();
    decoders[0]!.frames(150); // 1.5 s
    await tick();
    expect(player.nowPlaying()).toBe("Now playing: a [0:01 / 3:20]\nRequested by @u:hs");
  });
});
