import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { CHANNELS, SAMPLES_PER_CHANNEL, type Decoder } from "../audio/pipeline.js";
import type { ResolvedTrack } from "../audio/youtube.js";
import type { CallConnection } from "./player.js";

// Fakes of the Player's adapters, shared by the Player's and the bot's tests.

export class FakeCall extends EventEmitter<{ members: []; error: [unknown] }> implements CallConnection {
  private others = 1;
  joined = false;
  left = false;
  frames: Int16Array[] = [];
  /** Settles join() when the test holds joins. */
  private readonly joinGate: PromiseWithResolvers<void> | undefined;

  constructor(
    private readonly id: number,
    /** Every call's joins and leaves, in order. */
    private readonly events: string[],
    holdJoin: boolean,
  ) {
    super();
    this.joinGate = holdJoin ? Promise.withResolvers() : undefined;
  }
  async join() {
    this.events.push(`join ${this.id}`);
    await this.joinGate?.promise;
    this.joined = true;
  }
  finishJoin() {
    this.joinGate!.resolve();
  }
  failJoin(message: string) {
    this.joinGate!.reject(new Error(message));
  }
  async leave() {
    this.events.push(`leave ${this.id}`);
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

/** A decoder whose frames the test pushes by hand. */
export class FakeDecoder implements Decoder {
  stopped = false;
  private readonly out = new PassThrough({ objectMode: true });
  private failure: Error | undefined;
  readonly frames = this.read();
  private async *read(): AsyncGenerator<Int16Array> {
    for await (const frame of this.out) yield frame as Int16Array;
    if (this.failure && !this.stopped) throw this.failure;
  }
  stop() {
    this.stopped = true;
    this.out.end();
  }
  /** Sends n frames whose samples all have the value `sample`. */
  push(n: number, sample = 1) {
    for (let i = 0; i < n; i++) this.out.write(new Int16Array(SAMPLES_PER_CHANNEL * CHANNELS).fill(sample));
  }
  end() {
    this.out.end();
  }
  fail(message: string) {
    this.failure = new Error(message);
    this.out.end();
  }
}

/** Each word of a query is a track named after it; "name:SECONDS" gives it a duration. "none" finds nothing. */
export function lookUp(query: string): ResolvedTrack[] {
  if (query === "none") return [];
  return query.split(/\s+/).map((word) => {
    const [title = word, seconds] = word.split(":");
    return { title, url: `https://yt/${title}`, durationSec: seconds ? Number(seconds) : undefined };
  });
}
