import { EventEmitter } from "node:events";

/** A call still leaving counts as "out": as far as the player is concerned, it has left. */
export type CallState = "out" | "joining" | "in";

/** One stay in the room's call, as `CallSession` provides it: joined at most once, then left. */
export interface SingleUseCall {
  /** The call members changed. */
  on(event: "members", listener: () => void): unknown;
  /** The call broke and can't recover. Only emitted once join() has resolved. */
  on(event: "error", listener: (err: unknown) => void): unknown;
  /**
   * Joins the call. Rejects if joining fails, including when the call breaks while joining; it has left
   * the call by the time it rejects.
   */
  join(): Promise<void>;
  /** Leaves the call and releases it. Never rejects. */
  leave(): Promise<void>;
  /** The number of call members other than the bot. */
  otherMemberCount(): number;
  /** Resolves once the frame is buffered. Blocks while the buffer is full. */
  sendFrame(frame: Int16Array): Promise<void>;
  /** Drops audio that is buffered but not yet sent. */
  dropBufferedAudio(): void;
}

/** What join() rejects with when leave() cancels it. */
export class JoinCancelledError extends Error {
  constructor() {
    super("Left the call before joining it finished");
    this.name = "JoinCancelledError";
  }
}

/**
 * A room's call connection: opens a new `SingleUseCall` for each join, one at a time.
 *
 * matrix-js-sdk keeps one MatrixRTC session per room, so a call still leaving would end the next call's
 * membership. A join therefore waits until every earlier call has left.
 */
export class RoomCall extends EventEmitter<{
  /** The call members changed. */
  members: [];
  /** The call broke and can't recover. The connection has already started leaving it. */
  lost: [unknown];
}> {
  private current: SingleUseCall | undefined;
  private joining: { done: Promise<void>; cancel: AbortController } | undefined;
  /** Settles once every call opened so far has left. */
  private leaving: Promise<void> = Promise.resolve();

  constructor(private readonly open: () => SingleUseCall) {
    super();
  }

  get state(): CallState {
    if (this.current) return "in";
    return this.joining ? "joining" : "out";
  }

  /**
   * Joins the call, once any earlier call has left; resolves at once if already in it. Overlapping joins
   * share one. Rejects if joining fails, or with JoinCancelledError if leave() cancels it.
   */
  join(): Promise<void> {
    if (this.current) return Promise.resolve();
    if (!this.joining) {
      const cancel = new AbortController();
      const done = this.openAndJoin(cancel.signal).finally(() => {
        if (this.joining?.done === done) this.joining = undefined;
      });
      this.joining = { done, cancel };
    }
    return this.joining.done;
  }

  /** Leaves the call, cancelling a join under way. Resolves once every earlier call has left. Never rejects. */
  async leave(): Promise<void> {
    const joining = this.joining;
    this.joining = undefined;
    if (joining) {
      joining.cancel.abort();
      // A cancelled join leaves its call once it has joined; wait for that too.
      this.addLeave(joining.done);
    }
    this.leaveCurrent();
    await this.leaving;
  }

  /** The number of call members other than the bot; 0 when out of the call. */
  otherMemberCount(): number {
    return this.current?.otherMemberCount() ?? 0;
  }

  /**
   * Resolves once the frame is buffered. Blocks while the buffer is full, which paces playback.
   * Drops the frame when not in the call.
   */
  sendFrame(frame: Int16Array): Promise<void> {
    return this.current?.sendFrame(frame) ?? Promise.resolve();
  }

  /** Drops audio that is buffered but not yet sent. */
  dropBufferedAudio(): void {
    this.current?.dropBufferedAudio();
  }

  private async openAndJoin(cancelled: AbortSignal): Promise<void> {
    await this.leaving;
    if (cancelled.aborted) throw new JoinCancelledError();
    const call = this.open();
    call.on("members", () => {
      if (this.current === call) this.emit("members");
    });
    call.on("error", (err) => {
      if (this.current !== call) return;
      this.leaveCurrent();
      this.emit("lost", err);
    });
    await call.join();
    if (cancelled.aborted) {
      await call.leave();
      throw new JoinCancelledError();
    }
    this.current = call;
  }

  private leaveCurrent(): void {
    const call = this.current;
    this.current = undefined;
    if (call) this.addLeave(call.leave());
  }

  private addLeave(left: Promise<unknown>): void {
    this.leaving = Promise.allSettled([this.leaving, left]).then(() => undefined);
  }
}
