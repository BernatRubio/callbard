import type { CallConnection } from "./player.js";

export interface RoomCallListeners {
  /** The current call's members changed. */
  members(): void;
  /** The current call broke and can't recover. Leaving it is up to the listener. */
  lost(err: unknown): void;
}

/**
 * The room's call, as the Player holds it: the CallConnection the bot is in or joining, at most one at a time.
 * A new call waits until the calls opened before it have left: matrix-js-sdk keeps one MatrixRTC session per
 * room, so a call still leaving would end the new call's membership.
 */
export class RoomCall {
  private call: CallConnection | undefined;
  private joining: Promise<void> | undefined;
  /** Settles once every call opened so far has left. */
  private leaving: Promise<void> = Promise.resolve();
  /** Aborted by leave(), so that a join under way leaves its call once it has joined. */
  private giveUp = new AbortController();

  constructor(
    private readonly openCall: () => CallConnection,
    private readonly listeners: RoomCallListeners,
  ) {}

  /** The call the bot is in, once it has joined. */
  get current(): CallConnection | undefined {
    return this.call;
  }

  /** Whether the bot is in the call or joining it. */
  get active(): boolean {
    return this.call !== undefined || this.joining !== undefined;
  }

  /**
   * Joins the call unless the bot is already in it, sharing a join under way. Rejects if joining fails.
   * If leave() is called meanwhile, it resolves without being in the call.
   */
  async join(): Promise<void> {
    if (this.call) return;
    if (!this.joining) {
      const joining = this.openAndJoin(this.giveUp.signal).finally(() => {
        if (this.joining === joining) this.joining = undefined;
      });
      this.joining = joining;
    }
    await this.joining;
  }

  /** Leaves the call, and gives up a join under way. left() settles once it has left. */
  leave(): void {
    this.giveUp.abort();
    this.giveUp = new AbortController();
    if (this.joining) this.addLeave(this.joining); // it sees the abort and leaves once it has joined
    this.joining = undefined;
    const call = this.call;
    this.call = undefined;
    if (call) this.addLeave(call.leave());
  }

  /** Settles once every call opened so far has left. */
  left(): Promise<void> {
    return this.leaving;
  }

  private async openAndJoin(givenUp: AbortSignal): Promise<void> {
    await this.leaving;
    if (givenUp.aborted) return;
    const call = this.openCall();
    call.on("members", () => {
      if (this.call === call) this.listeners.members();
    });
    call.on("error", (err) => {
      if (this.call === call) this.listeners.lost(err);
    });
    await call.join();
    if (givenUp.aborted) {
      await call.leave();
      return;
    }
    this.call = call;
  }

  private addLeave(left: Promise<unknown>): void {
    this.leaving = Promise.allSettled([this.leaving, left]).then(() => undefined);
  }
}
