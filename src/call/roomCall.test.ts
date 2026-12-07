import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { JoinCancelledError, RoomCall, type SingleUseCall } from "./roomCall.js";

/** A call that joins and leaves when the test says so, if told to hold them. */
class FakeCall extends EventEmitter<{ members: []; error: [unknown] }> implements SingleUseCall {
  others = 1;
  frames: Int16Array[] = [];
  dropped = 0;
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
  }
  finishJoin() {
    this.joinGate.resolve();
  }
  failJoin(message: string) {
    this.joinGate.reject(new Error(message));
  }
  async leave() {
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
  async sendFrame(frame: Int16Array) {
    this.frames.push(frame);
  }
  dropBufferedAudio() {
    this.dropped++;
  }
}

function setup({ holdJoins = false, holdLeaves = false } = {}) {
  const calls: FakeCall[] = [];
  const events: string[] = [];
  const roomCall = new RoomCall(() => {
    const call = new FakeCall(calls.length, events, { joins: holdJoins, leaves: holdLeaves });
    calls.push(call);
    return call;
  });
  const lost: unknown[] = [];
  let memberChanges = 0;
  roomCall.on("lost", (err) => lost.push(err));
  roomCall.on("members", () => memberChanges++);
  return { roomCall, calls, events, lost, memberChanges: () => memberChanges };
}

const tick = () => new Promise((r) => setImmediate(r));
const frame = () => new Int16Array(4);

describe("RoomCall", () => {
  it("joins the room's call and leaves it", async () => {
    const { roomCall, calls, events } = setup({ holdJoins: true });
    expect(roomCall.state).toBe("out");
    const joined = roomCall.join();
    expect(roomCall.state).toBe("joining");
    await tick();
    calls[0]!.finishJoin();
    await joined;
    expect(roomCall.state).toBe("in");
    await roomCall.leave();
    expect(roomCall.state).toBe("out");
    expect(events).toEqual(["join 0", "leave 0", "left 0"]);
  });

  it("shares one join between overlapping joins, and doesn't join again while in the call", async () => {
    const { roomCall, calls } = setup();
    await Promise.all([roomCall.join(), roomCall.join()]);
    await roomCall.join();
    expect(calls).toHaveLength(1);
  });

  it("joins again only once the previous call has left", async () => {
    const { roomCall, calls, events } = setup({ holdLeaves: true });
    await roomCall.join();
    const left = roomCall.leave();
    const joined = roomCall.join();
    expect(roomCall.state).toBe("joining");
    await tick();
    expect(events).toEqual(["join 0", "leave 0"]);
    calls[0]!.finishLeave();
    await left;
    await tick();
    expect(events).toEqual(["join 0", "leave 0", "left 0", "join 1"]);
    calls[1]!.finishLeave();
    await joined;
    expect(roomCall.state).toBe("in");
  });

  describe("leaving during a join", () => {
    it("cancels the join, and leaves the call once it lands", async () => {
      const { roomCall, calls, events } = setup({ holdJoins: true });
      const joined = roomCall.join();
      await tick();
      let left = false;
      const leaving = roomCall.leave().then(() => (left = true));
      expect(roomCall.state).toBe("out");
      await tick();
      expect(left).toBe(false);
      calls[0]!.finishJoin();
      await expect(joined).rejects.toBeInstanceOf(JoinCancelledError);
      await leaving;
      expect(events).toEqual(["join 0", "leave 0", "left 0"]);
      expect(roomCall.state).toBe("out");
    });

    it("cancels a join still waiting for the previous call to leave, without joining", async () => {
      const { roomCall, calls, events } = setup({ holdLeaves: true });
      await roomCall.join();
      void roomCall.leave();
      const joined = roomCall.join();
      const left = roomCall.leave();
      calls[0]!.finishLeave();
      await expect(joined).rejects.toBeInstanceOf(JoinCancelledError);
      await left;
      expect(events).toEqual(["join 0", "leave 0", "left 0"]);
    });

    it("starts a later join only once the cancelled call has left", async () => {
      const { roomCall, calls, events } = setup({ holdJoins: true });
      const first = roomCall.join();
      await tick();
      const left = roomCall.leave();
      const second = roomCall.join();
      await tick();
      expect(events).toEqual(["join 0"]);
      calls[0]!.finishJoin();
      await expect(first).rejects.toBeInstanceOf(JoinCancelledError);
      await left;
      await tick();
      expect(events).toEqual(["join 0", "leave 0", "left 0", "join 1"]);
      calls[1]!.finishJoin();
      await second;
      expect(roomCall.state).toBe("in");
    });

    it("rejects with the join's own error if it fails", async () => {
      const { roomCall, calls } = setup({ holdJoins: true });
      const joined = roomCall.join();
      await tick();
      const left = roomCall.leave();
      calls[0]!.failJoin("no LiveKit service");
      await expect(joined).rejects.toThrow("no LiveKit service");
      await left;
      expect(roomCall.state).toBe("out");
    });
  });

  it("rejects a failed join and opens a new call for the next one", async () => {
    const { roomCall, calls } = setup({ holdJoins: true });
    const joined = roomCall.join();
    await tick();
    calls[0]!.failJoin("no LiveKit service");
    await expect(joined).rejects.toThrow("no LiveKit service");
    expect(roomCall.state).toBe("out");
    const again = roomCall.join();
    await tick();
    calls[1]!.finishJoin();
    await again;
    expect(roomCall.state).toBe("in");
  });

  it("leaves a call that breaks and says it was lost", async () => {
    const { roomCall, calls, events, lost } = setup();
    await roomCall.join();
    const err = new Error("membership manager failed");
    calls[0]!.emit("error", err);
    expect(roomCall.state).toBe("out");
    expect(lost).toEqual([err]);
    await roomCall.leave();
    expect(events).toEqual(["join 0", "leave 0", "left 0"]);
  });

  it("ignores errors and member changes from calls it isn't in", async () => {
    const { roomCall, calls, lost, memberChanges } = setup({ holdJoins: true });
    const joined = roomCall.join();
    await tick();
    calls[0]!.emit("error", new Error("too early"));
    calls[0]!.emit("members");
    calls[0]!.finishJoin();
    await joined;
    await roomCall.leave();
    calls[0]!.emit("error", new Error("too late"));
    calls[0]!.emit("members");
    expect(lost).toEqual([]);
    expect(memberChanges()).toBe(0);
  });

  it("reports member changes and counts the other members while in the call", async () => {
    const { roomCall, calls, memberChanges } = setup();
    expect(roomCall.otherMemberCount()).toBe(0);
    await roomCall.join();
    calls[0]!.others = 3;
    calls[0]!.emit("members");
    expect(memberChanges()).toBe(1);
    expect(roomCall.otherMemberCount()).toBe(3);
    await roomCall.leave();
    expect(roomCall.otherMemberCount()).toBe(0);
  });

  it("sends audio to the call it is in and drops it otherwise", async () => {
    const { roomCall, calls } = setup();
    await roomCall.sendFrame(frame());
    roomCall.dropBufferedAudio();
    await roomCall.join();
    await roomCall.sendFrame(frame());
    roomCall.dropBufferedAudio();
    await roomCall.leave();
    await roomCall.sendFrame(frame());
    expect(calls[0]!.frames).toHaveLength(1);
    expect(calls[0]!.dropped).toBe(1);
  });
});
