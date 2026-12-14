import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { CHANNELS, SAMPLES_PER_CHANNEL, type Decoder } from "../audio/pipeline.js";
import type { ResolvedTrack } from "../audio/youtube.js";
import { fakeCalls } from "../call/fakeCall.testing.js";
import { HELP_TEXT, parseCommand } from "./commands.js";
import { Player } from "./player.js";

const FRAME_SAMPLES = SAMPLES_PER_CHANNEL * CHANNELS;

/** A decoder whose frames the test pushes by hand. */
class FakeDecoder implements Decoder {
  stopped = false;
  constructor(readonly url: string) {}
  private readonly pushed = new PassThrough({ objectMode: true });
  private failure: Error | undefined;
  readonly frames = this.read();

  stop() {
    this.stopped = true;
    this.pushed.end();
  }
  /** Decodes n more frames. */
  push(n: number, sample = 257) {
    for (let i = 0; i < n; i++) this.pushed.write(new Int16Array(FRAME_SAMPLES).fill(sample));
  }
  end() {
    this.pushed.end();
  }
  fail(message: string) {
    this.failure = new Error(message);
    this.pushed.end();
  }
  private async *read(): AsyncGenerator<Int16Array> {
    for await (const frame of this.pushed) yield frame as Int16Array;
    if (this.failure && !this.stopped) throw this.failure;
  }
}

/** Each word of a query is a track named after it; "name:SECONDS" gives it a duration and "name:live" makes it a live stream. "none" finds nothing and "broken" fails. */
function lookUp(query: string): ResolvedTrack[] {
  if (query === "none") return [];
  if (query === "broken") throw new Error("lookup failed");
  return query.split(/\s+/).map((word) => {
    const [title = word, seconds] = word.split(":");
    if (seconds === "live") return { title, url: `https://yt/${title}`, live: true };
    return { title, url: `https://yt/${title}`, durationSec: seconds ? Number(seconds) : undefined };
  });
}

function setup({ holdJoins = false, holdLeaves = false } = {}) {
  const { open, calls, events, inCall } = fakeCalls({ holdJoins, holdLeaves });
  const decoders: FakeDecoder[] = [];
  const announcements: string[] = [];
  const held = new Map<string, Promise<void>>();
  /** Every query looked up, in order. */
  const lookups: string[] = [];
  const player = new Player({
    openCall: open,
    resolveTracks: async (query) => {
      lookups.push(query);
      await held.get(query);
      return lookUp(query);
    },
    startDecoder: (url) => {
      const d = new FakeDecoder(url);
      decoders.push(d);
      return d;
    },
    announce: (t) => void announcements.push(t),
    idleTimeoutMs: 60_000,
    defaultVolume: 100,
    log: pino({ level: "silent" }),
  });
  /** Sends a chat command to the player, as a room member would, and returns the reply. */
  const send = (text: string, sender = "@u:hs") => {
    const parsed = parseCommand(text);
    if (!parsed?.ok) throw new Error(`not a valid command: ${text}`);
    return player.run(parsed.command, sender);
  };
  /** Keeps the lookup of `query` pending until the returned function is called. */
  const hold = (query: string) => {
    const gate = Promise.withResolvers<void>();
    held.set(query, gate.promise);
    return () => gate.resolve();
  };
  /** Every frame sent to any call. */
  const frames = () => calls.flatMap((c) => c.frames);
  return { player, send, hold, lookups, calls, events, inCall, frames, decoders, announcements };
}

const tick = () => new Promise((r) => setImmediate(r));

describe("Player", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("joins the call on !play and plays tracks in order", async () => {
    const { send, inCall, frames, decoders, announcements } = setup();
    expect(await send("!play a b")).toBe("Queued 2 songs.");
    await tick();
    expect(inCall()).toBe(true);
    expect(announcements).toEqual(["Now playing: a"]);

    decoders[0]!.push(3);
    decoders[0]!.end();
    await tick();
    await tick();
    expect(frames()).toHaveLength(3);
    expect(announcements).toEqual(["Now playing: a", "Now playing: b"]);
  });

  it("replies to !play with what it queued", async () => {
    const { send } = setup();
    expect(await send("!play none")).toBe('No results for "none".');
    expect(await send("!play a")).toBeUndefined(); // the "Now playing" announcement says it all
    expect(await send("!play b")).toBe("Queued b at position 1.");
    expect(await send("!play c:3725")).toBe("Queued c (1:02:05) at position 2.");
    expect(await send("!play d e")).toBe("Queued 2 songs.");
    expect(await send("!play f")).toBe("Queued f at position 5.");
  });

  it("confirms a !play queued while an earlier one starts", async () => {
    const { send, hold, announcements } = setup();
    const releaseA = hold("a");
    const releaseB = hold("b");
    const replyA = send("!play a");
    const replyB = send("!play b");
    releaseA();
    expect(await replyA).toBeUndefined();
    expect(announcements).toEqual(["Now playing: a"]);
    releaseB();
    expect(await replyB).toBe("Queued b at position 1.");
  });

  it("queues songs in the order they were asked for, looking them up one at a time", async () => {
    const { send, hold, lookups, announcements } = setup();
    const releaseA = hold("a");
    const replyA = send("!play a");
    const replyB = send("!play b");
    await tick();
    expect(lookups).toEqual(["a"]);
    releaseA();
    expect(await replyA).toBeUndefined();
    expect(await replyB).toBe("Queued b at position 1.");
    expect(announcements).toEqual(["Now playing: a"]);
  });

  it("!playnext waits for an earlier !play, then plays after its song", async () => {
    const { send, hold, announcements } = setup();
    const release = hold("a b");
    const play = send("!play a b");
    const playNext = send("!playnext c");
    await tick();
    release();
    expect(await play).toBe("Queued 2 songs.");
    expect(await playNext).toBe("Queued c at position 1.");
    expect(announcements).toEqual(["Now playing: a"]);
    expect(await send("!queue")).toBe("Now playing: a\n\nUp next:\n1. c\n2. b");
  });

  it("puts the latest !playnext first, even if an earlier one takes longer to look up", async () => {
    const { send, hold } = setup();
    await send("!play a");
    const release = hold("b");
    const replies = [send("!playnext b"), send("!playnext c")];
    await tick();
    release();
    await Promise.all(replies);
    expect(await send("!queue")).toBe("Now playing: a\n\nUp next:\n1. c\n2. b");
  });

  it("looks up the next song even if a lookup failed", async () => {
    const { send, announcements } = setup();
    const failing = send("!play broken");
    const replyA = send("!play a");
    await expect(failing).rejects.toThrow("lookup failed");
    expect(await replyA).toBeUndefined();
    expect(announcements).toEqual(["Now playing: a"]);
  });

  it("!skip stops the current decoder and moves on", async () => {
    const { send, decoders, announcements } = setup();
    expect(await send("!skip")).toBe("Nothing is playing.");
    await send("!play a b");
    await tick();
    expect(await send("!skip")).toBe("Skipped a.");
    await tick();
    expect(decoders[0]!.stopped).toBe(true);
    expect(announcements.at(-1)).toBe("Now playing: b");
  });

  it("announces a failed track and continues with the next", async () => {
    const { send, decoders, announcements } = setup();
    await send("!play a b");
    await tick();
    decoders[0]!.fail("yt-dlp failed: Video unavailable");
    await tick();
    await tick();
    expect(announcements).toEqual([
      "Now playing: a",
      "Couldn't play a: yt-dlp failed: Video unavailable",
      "Now playing: b",
    ]);
  });

  describe("when songs keep failing", () => {
    it("clears the queue after three in a row", async () => {
      const { send, decoders, announcements } = setup();
      await send("!play a b c d e");
      for (let i = 0; i < 3; i++) {
        await tick();
        decoders[i]!.fail("blocked");
        await tick();
      }
      await tick();
      expect(decoders).toHaveLength(3);
      expect(announcements.slice(-2)).toEqual([
        "Couldn't play c: blocked",
        "3 songs in a row couldn't be played, so I cleared the rest of the queue (2).",
      ]);
      expect(await send("!np")).toBe("Nothing is playing.");
      expect(await send("!queue")).toBe("The queue is empty.");
    });

    it("keeps going when a song that played comes in between", async () => {
      const { send, decoders, announcements } = setup();
      await send("!play a b c d e");
      for (let i = 0; i < 4; i++) {
        await tick();
        if (i === 1) decoders[i]!.push(1);
        decoders[i]!.fail("blocked");
        await tick();
      }
      await tick();
      expect(announcements.at(-1)).toBe("Now playing: e");
    });

    it("says nothing about the queue when it has run out", async () => {
      const { send, decoders, announcements } = setup();
      await send("!play a b c");
      for (let i = 0; i < 3; i++) {
        await tick();
        decoders[i]!.fail("blocked");
        await tick();
      }
      await tick();
      expect(announcements.at(-1)).toBe("Couldn't play c: blocked");
    });
  });

  it("!pause holds playback and !resume continues", async () => {
    const { send, frames, decoders } = setup();
    expect(await send("!pause")).toBe("Nothing is playing.");
    expect(await send("!resume")).toBe("Nothing is paused.");
    await send("!play a");
    await tick();
    expect(await send("!pause")).toBe("Paused.");
    decoders[0]!.push(2);
    await tick();
    expect(frames()).toHaveLength(0);
    expect(await send("!resume")).toBe("Resumed.");
    await tick();
    expect(frames()).toHaveLength(2);
    expect(await send("!resume")).toBe("Nothing is paused.");
    expect(await send("!pause")).toBe("Paused.");
    expect(await send("!pause")).toBe("Nothing is playing.");
  });

  it("!skip while paused moves on to the next track", async () => {
    const { send, frames, decoders } = setup();
    await send("!play a b");
    await tick();
    await send("!pause");
    decoders[0]!.push(1);
    await tick();
    expect(await send("!skip")).toBe("Skipped a.");
    await tick();
    expect(decoders[0]!.stopped).toBe(true);
    expect(await send("!np")).toBe("Now playing: b [0:00]\nRequested by @u:hs"); // not paused
    decoders[1]!.push(1);
    await tick();
    expect(frames()).toHaveLength(1); // only b's frame; a's was dropped
  });

  it("!volume shows the volume and sets the gain", async () => {
    const { send, frames, decoders } = setup();
    expect(await send("!volume")).toBe("Volume: 100");
    await send("!play a");
    await tick();
    expect(await send("!volume 50")).toBe("Volume set to 50."); // gain 0.25
    expect(await send("!volume")).toBe("Volume: 50");
    decoders[0]!.push(1, 4096);
    await tick();
    expect(frames()[0]![0]).toBe(1024);
  });

  it("!stop clears everything and leaves the call", async () => {
    const { send, events, inCall, decoders } = setup();
    expect(await send("!stop")).toBe("I'm not in the call.");
    await send("!play a b");
    await tick();
    expect(await send("!stop")).toBe("Stopped and left the call.");
    await tick();
    expect(decoders[0]!.stopped).toBe(true);
    expect(inCall()).toBe(false);
    expect(events).toEqual(["join 0", "leave 0", "left 0"]);
    expect(await send("!np")).toBe("Nothing is playing.");
    expect(await send("!queue")).toBe("The queue is empty.");
    expect(await send("!stop")).toBe("I'm not in the call.");
  });

  it("reports a call it couldn't join, and tries a new call on the next !play", async () => {
    const { send, calls, events, inCall } = setup({ holdJoins: true });
    const play = send("!play a");
    await tick();
    calls[0]!.failJoin("no LiveKit service");
    await expect(play).rejects.toThrow("no LiveKit service");
    expect(await send("!stop")).toBe("I'm not in the call.");

    const again = send("!play a");
    await tick();
    calls[1]!.finishJoin();
    expect(await again).toBeUndefined();
    expect(inCall()).toBe(true);
    expect(events).toEqual(["join 0", "join 1"]);
  });

  it("sends audio to the call it is in, and drops what is buffered on !skip", async () => {
    const { send, calls, decoders } = setup();
    await send("!play a b");
    await tick();
    decoders[0]!.push(1);
    await tick();
    await send("!skip");
    await tick();
    expect(calls[0]!.dropped).toBe(1);
    await send("!stop");
    await send("!play c");
    await tick();
    decoders[2]!.push(2);
    await tick();
    expect(calls[0]!.frames).toHaveLength(1);
    expect(calls[1]!.frames).toHaveLength(2);
  });

  describe("!stop wins over the commands sent before it", () => {
    it("cancels a !play that is joining the call, and leaves the call once the join lands", async () => {
      const { send, calls, events, inCall, decoders, announcements } = setup({ holdJoins: true });
      const play = send("!play a");
      await tick();
      expect(events).toEqual(["join 0"]);
      const stop = send("!stop");
      await tick();
      calls[0]!.finishJoin();
      expect(await stop).toBe("Stopped and left the call.");
      expect(await play).toBeUndefined();
      expect(events).toEqual(["join 0", "leave 0", "left 0"]);
      expect(inCall()).toBe(false);
      expect(announcements).toEqual([]);
      expect(decoders).toHaveLength(0);
    });

    it("cancels a !play whose join then fails, without reporting the failure", async () => {
      const { send, calls, events } = setup({ holdJoins: true });
      const play = send("!play a");
      await tick();
      const stop = send("!stop");
      calls[0]!.failJoin("no LiveKit service");
      expect(await stop).toBe("Stopped and left the call.");
      expect(await play).toBeUndefined();
      expect(events).toEqual(["join 0"]);
    });

    it("cancels a !play that is still looking up its song", async () => {
      const { send, hold, calls } = setup();
      const release = hold("a");
      const play = send("!play a");
      expect(await send("!stop")).toBe("Stopped.");
      release();
      expect(await play).toBeUndefined();
      expect(calls).toHaveLength(0);
    });

    it("doesn't look up a !play that was waiting for another one's lookup, nor hold up a later !play", async () => {
      const { send, hold, lookups } = setup();
      const release = hold("a");
      const plays = [send("!play a"), send("!play b")];
      await tick();
      expect(await send("!stop")).toBe("Stopped.");
      expect(await send("!play c")).toBeUndefined(); // "a" is still being looked up
      release();
      expect(await Promise.all(plays)).toEqual([undefined, undefined]);
      expect(lookups).toEqual(["a", "c"]);
    });

    it("drops a !play still looking up its song when it leaves the call", async () => {
      const { send, hold, calls, announcements } = setup();
      await send("!join");
      const release = hold("a");
      const play = send("!play a");
      expect(await send("!stop")).toBe("Stopped and left the call.");
      release();
      expect(await play).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(announcements).toEqual([]);
    });

    it("still carries out a !play sent after the !stop, in a new call once the cancelled one has left", async () => {
      const { send, calls, events, inCall, announcements } = setup({ holdJoins: true });
      const first = send("!play a");
      await tick();
      const stop = send("!stop");
      const second = send("!play b");
      await tick();
      expect(events).toEqual(["join 0"]);
      calls[0]!.finishJoin();
      expect(await stop).toBe("Stopped and left the call.");
      await tick();
      expect(events).toEqual(["join 0", "leave 0", "left 0", "join 1"]);
      calls[1]!.finishJoin();
      expect(await second).toBeUndefined(); // it started right away
      expect(await first).toBeUndefined();
      expect(inCall()).toBe(true);
      expect(announcements).toEqual(["Now playing: b"]);
    });
  });

  describe("one call at a time", () => {
    it("joins again only once the previous call has left", async () => {
      const { send, calls, events, announcements } = setup({ holdLeaves: true });
      await send("!play a");
      await tick();
      const stop = send("!stop");
      const play = send("!play b");
      await tick();
      expect(events).toEqual(["join 0", "leave 0"]);
      calls[0]!.finishLeave();
      expect(await stop).toBe("Stopped and left the call.");
      expect(await play).toBeUndefined();
      expect(events).toEqual(["join 0", "leave 0", "left 0", "join 1"]);
      expect(announcements.at(-1)).toBe("Now playing: b");
    });

    it("cancels a !play waiting for the previous call to leave, without joining", async () => {
      const { send, calls, events } = setup({ holdLeaves: true });
      await send("!join");
      const firstStop = send("!stop");
      const play = send("!play a");
      await tick();
      const secondStop = send("!stop");
      calls[0]!.finishLeave();
      expect(await firstStop).toBe("Stopped and left the call.");
      expect(await secondStop).toBe("Stopped and left the call.");
      expect(await play).toBeUndefined();
      expect(events).toEqual(["join 0", "leave 0", "left 0"]);
      expect(calls).toHaveLength(1);
    });
  });

  describe("leaving the call on its own keeps a !play that is starting", () => {
    it("after the idle timeout", async () => {
      const { send, hold, calls, inCall, announcements } = setup();
      await send("!join");
      const release = hold("a");
      const play = send("!play a");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(inCall()).toBe(false);
      release();
      expect(await play).toBeUndefined();
      expect(calls).toHaveLength(2);
      expect(announcements).toEqual(["Leaving the call because nothing is playing.", "Now playing: a"]);
    });

    it("after losing the call", async () => {
      const { send, hold, calls, events, inCall, announcements } = setup();
      await send("!join");
      const release = hold("a");
      const play = send("!play a");
      calls[0]!.break();
      await tick();
      expect(inCall()).toBe(false);
      release();
      expect(await play).toBeUndefined();
      expect(events).toEqual(["join 0", "leave 0", "left 0", "join 1"]);
      expect(announcements).toEqual(["Lost the connection to the call.", "Now playing: a"]);
    });
  });

  it("ignores a call breaking before it has joined or after it has left", async () => {
    const { send, calls, announcements } = setup({ holdJoins: true });
    const play = send("!play a");
    await tick();
    calls[0]!.break(new Error("too early"));
    calls[0]!.finishJoin();
    expect(await play).toBeUndefined();
    await send("!stop");
    calls[0]!.break(new Error("too late"));
    expect(announcements).toEqual(["Now playing: a"]);
  });

  it("leaves after the idle timeout when the queue runs out", async () => {
    const { send, inCall, decoders, announcements } = setup();
    await send("!play a");
    await tick();
    decoders[0]!.end();
    await tick();
    await tick();
    expect(await send("!np")).toBe("Nothing is playing.");
    expect(inCall()).toBe(true);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(inCall()).toBe(false);
    expect(announcements.at(-1)).toBe("Leaving the call because nothing is playing.");
  });

  it("a new track cancels the idle timer", async () => {
    const { send, inCall, decoders, announcements } = setup();
    await send("!play a");
    await tick();
    decoders[0]!.end();
    await tick();
    await tick();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await send("!play b")).toBeUndefined();
    await tick();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(inCall()).toBe(true);
    expect(announcements.at(-1)).toBe("Now playing: b");
  });

  it("leaves when nobody else is in the call for the idle timeout", async () => {
    const { send, calls, inCall, announcements } = setup();
    await send("!play a");
    await tick();
    calls[0]!.setOthers(0);
    await vi.advanceTimersByTimeAsync(59_000);
    calls[0]!.setOthers(1); // someone came back
    await vi.advanceTimersByTimeAsync(60_000);
    expect(inCall()).toBe(true);

    calls[0]!.setOthers(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(inCall()).toBe(false);
    expect(announcements.at(-1)).toBe("Leaving the call because nobody else is in the call.");
  });

  it("leaves an empty call even when playback starts there", async () => {
    const { send, calls, inCall, announcements } = setup();
    expect(await send("!join")).toBe("Joined the call. Use !play to start the music.");
    calls[0]!.setOthers(0);
    await send("!play a");
    await tick();
    expect(announcements).toEqual(["Now playing: a"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(inCall()).toBe(false);
    expect(announcements.at(-1)).toBe("Leaving the call because nobody else is in the call.");
  });

  it("!join alone joins once and starts the idle timer", async () => {
    const { send, calls, inCall } = setup();
    const joined = "Joined the call. Use !play to start the music.";
    expect(await Promise.all([send("!join"), send("!join")])).toEqual([joined, joined]);
    expect(calls).toHaveLength(1);
    expect(await send("!join")).toBe("I'm already in the call.");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(inCall()).toBe(false);
  });

  it("prefetches the next track near the end of the current one and uses it", async () => {
    const { send, decoders } = setup();
    // 21 s track: prefetch starts once 1 s (100 frames) has played.
    await send("!play a:21 b");
    await tick();
    decoders[0]!.push(99);
    await tick();
    expect(decoders).toHaveLength(1);
    decoders[0]!.push(1);
    await tick();
    expect(decoders).toHaveLength(2); // b is warming up

    decoders[0]!.end();
    await tick();
    await tick();
    expect(await send("!np")).toBe("Now playing: b [0:00]\nRequested by @u:hs");
    expect(decoders).toHaveLength(2); // reused, not restarted
    expect(decoders[1]!.stopped).toBe(false);
  });

  it("discards a prefetched decoder when the next track changes", async () => {
    const { send, decoders } = setup();
    await send("!play a:1 b c");
    await tick();
    decoders[0]!.push(1);
    await tick();
    expect(decoders).toHaveLength(2); // prefetching b
    expect(await send("!remove 1")).toBe("Removed b.");
    decoders[0]!.end();
    await tick();
    await tick();
    expect(decoders[1]!.stopped).toBe(true);
    expect(await send("!np")).toBe("Now playing: c [0:00]\nRequested by @u:hs");
    expect(decoders).toHaveLength(3);
  });

  it("prefetches a song put first by !playnext instead of the one it replaced", async () => {
    const { send, decoders } = setup();
    await send("!play a:1 b");
    await tick();
    decoders[0]!.push(1);
    await tick();
    expect(decoders.map((d) => d.url)).toEqual(["https://yt/a", "https://yt/b"]); // prefetching b
    await send("!playnext x");
    decoders[0]!.push(1);
    await tick();
    expect(decoders[1]!.stopped).toBe(true);
    expect(decoders.map((d) => d.url)).toEqual(["https://yt/a", "https://yt/b", "https://yt/x"]);

    decoders[0]!.end();
    await tick();
    await tick();
    expect(await send("!np")).toBe("Now playing: x [0:00]\nRequested by @u:hs");
    expect(decoders).toHaveLength(3); // x's prefetched decoder, not a new one
    expect(decoders[2]!.stopped).toBe(false);
  });

  it("stops a prefetched decoder once !clear empties the queue", async () => {
    const { send, decoders } = setup();
    await send("!play a:1 b");
    await tick();
    decoders[0]!.push(1);
    await tick();
    await send("!clear");
    decoders[0]!.push(1);
    await tick();
    expect(decoders[1]!.stopped).toBe(true); // before a ends
  });

  it("stop() stops a prefetched decoder", async () => {
    const { player, send, decoders } = setup();
    await send("!play a:1 b");
    await tick();
    decoders[0]!.push(1);
    await tick();
    await player.stop();
    expect(decoders[1]!.stopped).toBe(true);
  });

  it("!np shows the elapsed time, who asked for the song and whether it's paused", async () => {
    const { send, decoders } = setup();
    expect(await send("!np")).toBe("Nothing is playing.");
    await send("!play a:200", "@x:hs");
    await tick();
    decoders[0]!.push(150); // 1.5 s
    await tick();
    expect(await send("!np")).toBe("Now playing: a [0:01 / 3:20]\nRequested by @x:hs");
    await send("!pause");
    expect(await send("!np")).toBe("Now playing: a [0:01 / 3:20] (paused)\nRequested by @x:hs");
  });

  it("!queue lists the current track and what plays next", async () => {
    const { send } = setup();
    expect(await send("!queue")).toBe("The queue is empty.");
    await send("!play a:61 b c:3600");
    expect(await send("!queue")).toBe("Now playing: a (1:01)\n\nUp next:\n1. b\n2. c (1:00:00)");
  });

  it("says when a song is a live stream, which holds up the queue until it's skipped", async () => {
    const { send, announcements } = setup();
    await send("!play a:live");
    await tick();
    expect(announcements).toEqual(["Now playing: a (live). It doesn't end by itself: use !skip to move on."]);
    expect(await send("!play b:live")).toBe("Queued b (live) at position 1.");
    expect(await send("!np")).toBe("Now playing: a [0:00, live]\nRequested by @u:hs");
    expect(await send("!queue")).toBe("Now playing: a (live)\n\nUp next:\n1. b (live)");
  });

  it("!queue lists the first 15 tracks and counts the rest", async () => {
    const { send } = setup();
    await send(`!play ${Array.from({ length: 18 }, (_, i) => `t${i}`).join(" ")}`); // t0 plays, 17 wait
    const lines = (await send("!queue"))!.split("\n");
    expect(lines.slice(-3)).toEqual(["14. t14", "15. t15", "…and 2 more"]);
  });

  it("!remove takes a track off the queue by position", async () => {
    const { send } = setup();
    await send("!play a b c");
    expect(await send("!remove 2")).toBe("Removed c.");
    expect(await send("!remove 2")).toBe("There is no song at position 2. The queue has 1.");
    expect(await send("!queue")).toBe("Now playing: a\n\nUp next:\n1. b");
  });

  it("!playnext puts the song first in the queue", async () => {
    const { send } = setup();
    await send("!play a b c");
    expect(await send("!playnext d")).toBe("Queued d at position 1.");
    expect(await send("!queue")).toBe("Now playing: a\n\nUp next:\n1. d\n2. b\n3. c");
  });

  it("!playnext with several songs puts them all first, in order", async () => {
    const { send } = setup();
    await send("!play a b");
    expect(await send("!playnext c d")).toBe("Queued 2 songs to play next.");
    expect(await send("!queue")).toBe("Now playing: a\n\nUp next:\n1. c\n2. d\n3. b");
  });

  it("!playnext with nothing playing joins the call and plays the song", async () => {
    const { send, inCall, announcements } = setup();
    expect(await send("!playnext a")).toBeUndefined(); // the "Now playing" announcement says it all
    await tick();
    expect(inCall()).toBe(true);
    expect(announcements).toEqual(["Now playing: a"]);
  });

  it("!clear empties the queue and keeps the current track", async () => {
    const { send } = setup();
    expect(await send("!clear")).toBe("The queue is already empty.");
    await send("!play a b c");
    expect(await send("!clear")).toBe("Cleared 2 songs from the queue.");
    await send("!play d");
    expect(await send("!clear")).toBe("Cleared 1 song from the queue.");
    expect(await send("!queue")).toBe("Now playing: a\n\nUp next:\nThe queue is empty.");
  });

  it("!help lists the commands", async () => {
    const { send } = setup();
    expect(await send("!help")).toBe(HELP_TEXT);
  });
});
