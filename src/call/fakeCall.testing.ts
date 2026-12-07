import { EventEmitter } from "node:events";
import type { SingleUseCall } from "./roomCall.js";

/** A call whose joins and leaves finish when the test says so, if told to hold them. */
export class FakeCall extends EventEmitter<{ members: []; error: [unknown] }> implements SingleUseCall {
  /** Call members other than the bot. */
  others = 1;
  readonly frames: Int16Array[] = [];
  dropped = 0;
  /** join() has resolved. */
  joined = false;
  /** leave() has been called. */
  leaving = false;
  private readonly joinGate = Promise.withResolvers<void>();
  private readonly leaveGate = Promise.withResolvers<void>();

  constructor(
    private readonly id: number,
    /** Every call's joins and leaves, in order. */
    private readonly events: string[],
    hold: { joins: boolean; leaves: boolean },
  ) {
    super();
    if (!hold.joins) this.joinGate.resolve();
    if (!hold.leaves) this.leaveGate.resolve();
  }
  async join() {
    this.events.push(`join ${this.id}`);
    await this.joinGate.promise;
    this.joined = true;
  }
  finishJoin() {
    this.joinGate.resolve();
  }
  failJoin(message: string) {
    this.joinGate.reject(new Error(message));
  }
  async leave() {
    this.leaving = true;
    this.events.push(`leave ${this.id}`);
    await this.leaveGate.promise;
    this.events.push(`left ${this.id}`);
  }
  finishLeave() {
    this.leaveGate.resolve();
  }
  otherMemberCount() {
    return this.others;
  }
  /** The call members change. */
  setOthers(n: number) {
    this.others = n;
    this.emit("members");
  }
  /** The call breaks, as when the membership manager fails. */
  break(err: unknown = new Error("membership manager failed")) {
    this.emit("error", err);
  }
  async sendFrame(frame: Int16Array) {
    this.frames.push(frame);
  }
  dropBufferedAudio() {
    this.dropped++;
  }
}

/** Opens fake calls, one per join, and records their joins and leaves in one log. */
export function fakeCalls({ holdJoins = false, holdLeaves = false } = {}) {
  const calls: FakeCall[] = [];
  const events: string[] = [];
  const open = () => {
    const call = new FakeCall(calls.length, events, { joins: holdJoins, leaves: holdLeaves });
    calls.push(call);
    return call;
  };
  /** Whether the bot is in a call: one has joined and hasn't started leaving. */
  const inCall = () => calls.some((c) => c.joined && !c.leaving);
  return { open, calls, events, inCall };
}
