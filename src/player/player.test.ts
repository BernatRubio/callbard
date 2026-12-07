import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { CHANNELS, SAMPLES_PER_CHANNEL, type Decoder } from "../audio/pipeline.js";

const FRAME_SAMPLES = SAMPLES_PER_CHANNEL * CHANNELS;
import type { ResolvedTrack } from "../audio/youtube.js";
import { HELP_TEXT, parseCommand } from "./commands.js";
import { Player, type CallConnection, type CallState } from "./player.js";

/** A call connection whose joins finish when the test says so, if told to hold them. */
class FakeCall extends EventEmitter<{ members: []; lost: [unknown] }> implements CallConnection {
  state: CallState = "out";
  joins = 0;
  leaves = 0;
  frames: Int16Array[] = [];
  private others = 1;
  private pendingJoin: PromiseWithResolvers<void> | undefined;

  constructor(private readonly holdJoins: boolean) {
    super();
  }
  join() {
    if (this.state === "in") return Promise.resolve();
    if (!this.pendingJoin) {
      this.joins++;
      this.state = "joining";
      this.pendingJoin = Promise.withResolvers();
      // Like a real call, it joins asynchronously.
      if (!this.holdJoins) queueMicrotask(() => this.finishJoin());
    }
    return this.pendingJoin.promise;
  }
  finishJoin() {
    this.settleJoin("in");
  }
  failJoin(message: string) {
    this.settleJoin("out", new Error(message));
  }
  async leave() {
    this.settleJoin("out", new Error("left before joining finished"));
    if (this.state === "in") this.leaves++;
    this.state = "out";
  }
  /** The call breaks, as when the membership manager fails. */
  lose() {
    this.state = "out";
    this.leaves++;
    this.emit("lost", new Error("membership manager failed"));
  }
  otherMemberCount() {
    return this.state === "in" ? this.others : 0;
  }
  setOthers(n: number) {
    this.others = n;
    this.emit("members");
  }
  async sendFrame(frame: Int16Array) {
    if (this.state === "in") this.frames.push(frame);
  }
  dropBufferedAudio() {}

  private settleJoin(state: CallState, err?: Error) {
    const pending = this.pendingJoin;
    if (!pending) return;
    this.pendingJoin = undefined;
    this.state = state;
    if (err) pending.reject(err);
    else pending.resolve();
  }
}

/** A decoder whose frames the test pushes by hand. */
class FakeDecoder implements Decoder {
  stopped = false;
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

/** Each word of a query is a track named after it; "name:SECONDS" gives it a duration. "none" finds nothing. */
function lookUp(query: string): ResolvedTrack[] {
  if (query === "none") return [];
  return query.split(/\s+/).map((word) => {
    const [title = word, seconds] = word.split(":");
    return { title, url: `https://yt/${title}`, durationSec: seconds ? Number(seconds) : undefined };
  });
}

function setup({ holdJoins = false } = {}) {
  const call = new FakeCall(holdJoins);
  const decoders: FakeDecoder[] = [];
  const announcements: string[] = [];
  const held = new Map<string, Promise<void>>();
  const player = new Player({
    call,
    resolveTracks: async (query) => {
      await held.get(query);
      return lookUp(query);
    },
    startDecoder: () => {
      const d = new FakeDecoder();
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
  return { player, send, hold, call, decoders, announcements };
}

const tick = () => new Promise((r) => setImmediate(r));

describe("Player", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("joins the call on !play and plays tracks in order", async () => {
    const { send, call, decoders, announcements } = setup();
    expect(await send("!play a b")).toBe("Queued 2 songs.");
    await tick();
    expect(call.state).toBe("in");
    expect(announcements).toEqual(["Now playing: a"]);

    decoders[0]!.push(3);
    decoders[0]!.end();
    await tick();
    await tick();
    expect(call.frames).toHaveLength(3);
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

  it("!pause holds playback and !resume continues", async () => {
    const { send, call, decoders } = setup();
    expect(await send("!pause")).toBe("Nothing is playing.");
    expect(await send("!resume")).toBe("Nothing is paused.");
    await send("!play a");
    await tick();
    expect(await send("!pause")).toBe("Paused.");
    decoders[0]!.push(2);
    await tick();
    expect(call.frames).toHaveLength(0);
    expect(await send("!resume")).toBe("Resumed.");
    await tick();
    expect(call.frames).toHaveLength(2);
    expect(await send("!resume")).toBe("Nothing is paused.");
    expect(await send("!pause")).toBe("Paused.");
    expect(await send("!pause")).toBe("Nothing is playing.");
  });

  it("!skip while paused moves on to the next track", async () => {
    const { send, call, decoders } = setup();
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
    expect(call.frames).toHaveLength(1); // only b's frame; a's was dropped
  });

  it("!volume shows the volume and sets the gain", async () => {
    const { send, call, decoders } = setup();
    expect(await send("!volume")).toBe("Volume: 100");
    await send("!play a");
    await tick();
    expect(await send("!volume 50")).toBe("Volume set to 50."); // gain 0.25
    expect(await send("!volume")).toBe("Volume: 50");
    decoders[0]!.push(1, 4096);
    await tick();
    expect(call.frames[0]![0]).toBe(1024);
  });

  it("!stop clears everything and leaves the call", async () => {
    const { send, call, decoders } = setup();
    expect(await send("!stop")).toBe("I'm not in the call.");
    await send("!play a b");
    await tick();
    expect(await send("!stop")).toBe("Stopped and left the call.");
    await tick();
    expect(decoders[0]!.stopped).toBe(true);
    expect(call.state).toBe("out");
    expect(await send("!np")).toBe("Nothing is playing.");
    expect(await send("!queue")).toBe("The queue is empty.");
    expect(await send("!stop")).toBe("I'm not in the call.");
  });

  it("reports a call it couldn't join", async () => {
    const { send, call } = setup({ holdJoins: true });
    const play = send("!play a");
    await tick();
    call.failJoin("no LiveKit service");
    await expect(play).rejects.toThrow("no LiveKit service");
    expect(await send("!stop")).toBe("I'm not in the call.");
  });

  describe("!stop wins over the commands sent before it", () => {
    it("cancels a !play that is joining the call", async () => {
      const { send, call, decoders, announcements } = setup({ holdJoins: true });
      const play = send("!play a");
      await tick();
      expect(call.state).toBe("joining");
      expect(await send("!stop")).toBe("Stopped and left the call.");
      expect(await play).toBeUndefined();
      expect(call.state).toBe("out");
      expect(announcements).toEqual([]);
      expect(decoders).toHaveLength(0);
    });

    it("cancels a !play that is still looking up its song", async () => {
      const { send, hold, call } = setup();
      const release = hold("a");
      const play = send("!play a");
      expect(await send("!stop")).toBe("Stopped.");
      release();
      expect(await play).toBeUndefined();
      expect(call.joins).toBe(0);
    });

    it("drops a !play still looking up its song when it leaves the call", async () => {
      const { send, hold, call, announcements } = setup();
      await send("!join");
      const release = hold("a");
      const play = send("!play a");
      expect(await send("!stop")).toBe("Stopped and left the call.");
      release();
      expect(await play).toBeUndefined();
      expect(call.joins).toBe(1);
      expect(announcements).toEqual([]);
    });

    it("still carries out a !play sent after the !stop", async () => {
      const { send, call, announcements } = setup({ holdJoins: true });
      const first = send("!play a");
      await tick();
      const stop = send("!stop");
      const second = send("!play b");
      await tick();
      expect(await stop).toBe("Stopped and left the call.");
      call.finishJoin();
      expect(await second).toBeUndefined(); // it started right away
      expect(await first).toBeUndefined();
      expect(call.joins).toBe(2);
      expect(announcements).toEqual(["Now playing: b"]);
    });
  });

  describe("leaving the call on its own keeps a !play that is starting", () => {
    it("after the idle timeout", async () => {
      const { send, hold, call, announcements } = setup();
      await send("!join");
      const release = hold("a");
      const play = send("!play a");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(call.state).toBe("out");
      release();
      expect(await play).toBeUndefined();
      expect(call.joins).toBe(2);
      expect(announcements).toEqual(["Leaving the call because nothing is playing.", "Now playing: a"]);
    });

    it("after losing the call", async () => {
      const { send, hold, call, announcements } = setup();
      await send("!join");
      const release = hold("a");
      const play = send("!play a");
      call.lose();
      await tick();
      expect(call.state).toBe("out");
      release();
      expect(await play).toBeUndefined();
      expect(call.joins).toBe(2);
      expect(announcements).toEqual(["Lost the connection to the call.", "Now playing: a"]);
    });
  });

  it("leaves after the idle timeout when the queue runs out", async () => {
    const { send, call, decoders, announcements } = setup();
    await send("!play a");
    await tick();
    decoders[0]!.end();
    await tick();
    await tick();
    expect(await send("!np")).toBe("Nothing is playing.");
    expect(call.state).toBe("in");

    await vi.advanceTimersByTimeAsync(60_000);
    expect(call.state).toBe("out");
    expect(announcements.at(-1)).toBe("Leaving the call because nothing is playing.");
  });

  it("a new track cancels the idle timer", async () => {
    const { send, call, decoders, announcements } = setup();
    await send("!play a");
    await tick();
    decoders[0]!.end();
    await tick();
    await tick();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await send("!play b")).toBeUndefined();
    await tick();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(call.state).toBe("in");
    expect(announcements.at(-1)).toBe("Now playing: b");
  });

  it("leaves when nobody else is in the call for the idle timeout", async () => {
    const { send, call, announcements } = setup();
    await send("!play a");
    await tick();
    call.setOthers(0);
    await vi.advanceTimersByTimeAsync(59_000);
    call.setOthers(1); // someone came back
    await vi.advanceTimersByTimeAsync(60_000);
    expect(call.state).toBe("in");

    call.setOthers(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(call.state).toBe("out");
    expect(announcements.at(-1)).toBe("Leaving the call because nobody else is in the call.");
  });

  it("leaves an empty call even when playback starts there", async () => {
    const { send, call, announcements } = setup();
    expect(await send("!join")).toBe("Joined the call. Use !play to start the music.");
    call.setOthers(0);
    await send("!play a");
    await tick();
    expect(announcements).toEqual(["Now playing: a"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(call.state).toBe("out");
    expect(announcements.at(-1)).toBe("Leaving the call because nobody else is in the call.");
  });

  it("!join alone joins once and starts the idle timer", async () => {
    const { send, call } = setup();
    const joined = "Joined the call. Use !play to start the music.";
    expect(await Promise.all([send("!join"), send("!join")])).toEqual([joined, joined]);
    expect(call.joins).toBe(1);
    expect(await send("!join")).toBe("I'm already in the call.");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(call.state).toBe("out");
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
