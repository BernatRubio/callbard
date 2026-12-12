import { TypedEventEmitter } from "matrix-js-sdk";
import {
  MatrixRTCSessionEvent,
  type CallMembership,
  type MatrixRTCSession,
  type MatrixRTCSessionEventHandlerMap,
} from "matrix-js-sdk/lib/matrixrtc/index.js";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { CallSession, type Publisher, type PublishTarget } from "./rtcSession.js";

const USER = "@bot:example.org";
const DEVICE = "BOTDEVICE";
const SERVICE_URL = "https://livekit-jwt.example.org";
const OPENID_TOKEN = { access_token: "openid", token_type: "Bearer", matrix_server_name: "example.org", expires_in: 3600 };

/** The steps a join takes, as the fakes record them. Any of them can be made to fail. */
type Step = "load members" | "recalculate memberships" | "get OpenID token" | "connect" | "publish";

/** The room's MatrixRTC session. Like the real one, it keeps the media keys it has received and can replay them. */
class FakeSession extends TypedEventEmitter<MatrixRTCSessionEvent, MatrixRTCSessionEventHandlerMap> {
  memberships: CallMembership[] = [];
  joinedWith: Parameters<MatrixRTCSession["join"]> | undefined;
  failLeave = false;
  private readonly keys: { identity: string; index: number; key: Uint8Array<ArrayBuffer> }[] = [];

  constructor(private readonly fakes: Fakes) {
    super();
  }
  async ensureRecalculateSessionMembers() {
    this.fakes.step("recalculate memberships");
  }
  join(...args: Parameters<MatrixRTCSession["join"]>) {
    this.fakes.events.push("join session");
    this.joinedWith = args;
  }
  async leave() {
    this.fakes.events.push("leave session");
    if (this.failLeave) throw new Error("could not send the leave event");
    return true;
  }
  reemitEncryptionKeys() {
    for (const k of this.keys) this.emitKey(k);
  }
  /** A call member's media key arrives. */
  receiveKey(identity: string, index: number) {
    const k = { identity, index, key: new Uint8Array([index]) };
    this.keys.push(k);
    this.emitKey(k);
  }
  setMembers(...members: [userId: string, deviceId: string][]) {
    this.memberships = members.map(([userId, deviceId]) => ({ userId, deviceId }) as CallMembership);
    this.emit(MatrixRTCSessionEvent.MembershipsChanged, [], this.memberships);
  }
  private emitKey({ identity, index, key }: (typeof this.keys)[number]) {
    const [userId = "", deviceId = ""] = identity.split(/:(?=[^:]+$)/);
    this.emit(MatrixRTCSessionEvent.EncryptionKeyChanged, key, index, { userId, deviceId, memberId: identity }, identity);
  }
}

/** A LiveKit publisher whose connect finishes when the test says so, if told to hold it. */
class FakePublisher implements Publisher {
  target: PublishTarget | undefined;
  /** The LiveKit connection drops for good. */
  lose: (err: unknown) => void = () => {};
  failClose = false;
  frames: Int16Array[] = [];
  private readonly connectGate = Promise.withResolvers<void>();

  constructor(
    private readonly fakes: Fakes,
    holdConnect: boolean,
  ) {
    if (!holdConnect) this.connectGate.resolve();
  }
  async connect(target: PublishTarget, onLost: (err: unknown) => void) {
    this.fakes.step("connect");
    this.target = target;
    this.lose = onLost;
    await this.connectGate.promise;
  }
  finishConnect() {
    this.connectGate.resolve();
  }
  setKey(identity: string, index: number) {
    this.fakes.events.push(`set key ${identity} #${index}`);
  }
  async publish() {
    this.fakes.step("publish");
  }
  async sendFrame(frame: Int16Array) {
    this.frames.push(frame);
  }
  dropBufferedAudio() {}
  async close() {
    this.fakes.events.push("close publisher");
    if (this.failClose) throw new Error("could not disconnect");
  }
}

class Fakes {
  /** Every step of every fake, in order. */
  readonly events: string[] = [];
  constructor(private readonly failAt: Step | undefined) {}
  step(step: Step) {
    this.events.push(step);
    if (step === this.failAt) throw new Error(`${step} failed`);
  }
}

function setup({ failAt, holdConnect = false }: { failAt?: Step; holdConnect?: boolean } = {}) {
  const fakes = new Fakes(failAt);
  const session = new FakeSession(fakes);
  const publisher = new FakePublisher(fakes, holdConnect);
  const call = new CallSession({
    client: {
      getSafeUserId: () => USER,
      getDeviceId: () => DEVICE,
      getDomain: () => "example.org",
      getRTCTransports: async () => [{ type: "livekit", livekit_service_url: SERVICE_URL }],
      getOpenIdToken: async () => {
        fakes.step("get OpenID token");
        return OPENID_TOKEN;
      },
    },
    room: {
      roomId: "!room:example.org",
      loadMembersIfNeeded: async () => {
        fakes.step("load members");
        return true;
      },
    },
    session,
    publisher,
    log: pino({ level: "silent" }),
  });
  let memberChanges = 0;
  const errors: unknown[] = [];
  call.on("members", () => memberChanges++);
  call.on("error", (err) => errors.push(err));
  return { call, session, publisher, events: fakes.events, errors, memberChanges: () => memberChanges };
}

const tick = () => new Promise((r) => setImmediate(r));

describe("CallSession", () => {
  it("loads the room's members before joining the call, so it counts and keys every member", async () => {
    const { call, events } = setup();
    await call.join();

    expect(events.slice(0, 3)).toEqual(["load members", "recalculate memberships", "join session"]);
  });

  it("joins in compatibility mode and connects to the homeserver's LiveKit service", async () => {
    const { call, session, publisher } = setup();
    await call.join();

    expect(session.joinedWith).toEqual([
      { userId: USER, deviceId: DEVICE, memberId: `${USER}:${DEVICE}` },
      [{ type: "livekit", livekit_service_url: SERVICE_URL }],
      { manageMediaKeys: true, membershipEventExpiryMs: 15 * 60_000 },
    ]);
    expect(publisher.target).toEqual({
      serviceUrl: SERVICE_URL,
      roomId: "!room:example.org",
      deviceId: DEVICE,
      openIdToken: OPENID_TOKEN,
    });
  });

  it("sets the media keys that arrived while connecting once connected, before publishing", async () => {
    const { call, session, publisher, events } = setup({ holdConnect: true });
    session.receiveKey("@alice:example.org:ALICE", 0);
    const joined = call.join();
    await tick();
    session.receiveKey("@bob:example.org:BOB", 0);
    await tick();
    expect(events.filter((e) => e.startsWith("set key"))).toEqual([]);

    publisher.finishConnect();
    await joined;

    expect(events.slice(events.indexOf("connect"))).toEqual([
      "connect",
      "set key @alice:example.org:ALICE #0",
      "set key @bob:example.org:BOB #0",
      "publish",
    ]);
  });

  it("sets later media keys under the member's LiveKit identity", async () => {
    const { call, session, events } = setup();
    await call.join();

    session.receiveKey("@alice:example.org:ALICE", 1);

    expect(events.at(-1)).toBe("set key @alice:example.org:ALICE #1");
  });

  it.each<Step>(["load members", "recalculate memberships", "get OpenID token", "connect", "publish"])(
    "leaves the call and rethrows when %s fails",
    async (step) => {
      const { call, events } = setup({ failAt: step });

      await expect(call.join()).rejects.toThrow(`${step} failed`);
      expect(events.slice(-2).sort()).toEqual(["close publisher", "leave session"]);
    },
  );

  it("leaves the call and rejects when the membership breaks while joining", async () => {
    const { call, session, publisher, events, errors } = setup({ holdConnect: true });
    const joined = call.join();
    await tick();
    const err = new Error("membership manager failed");

    session.emit(MatrixRTCSessionEvent.MembershipManagerError, err);
    await tick();
    expect(events).not.toContain("leave session"); // the LiveKit connection is still being made
    publisher.finishConnect();

    await expect(joined).rejects.toBe(err);
    expect(events.slice(-2).sort()).toEqual(["close publisher", "leave session"]);
    expect(events).not.toContain("publish");
    expect(errors).toEqual([]);
  });

  it("stops following the session once left, even if leaving fails", async () => {
    const { call, session, publisher, events, errors, memberChanges } = setup();
    await call.join();
    session.failLeave = true;
    publisher.failClose = true;

    await expect(call.leave()).resolves.toBeUndefined();
    const eventsAfterLeave = events.length;
    session.receiveKey("@alice:example.org:ALICE", 0);
    session.setMembers(["@alice:example.org", "ALICE"]);
    session.emit(MatrixRTCSessionEvent.MembershipManagerError, new Error("too late"));

    expect(events.length).toBe(eventsAfterLeave);
    expect(memberChanges()).toBe(0);
    expect(errors).toEqual([]);
  });

  it("counts every call member but this device, including the bot account's other devices", async () => {
    const { call, session } = setup();
    await call.join();

    session.setMembers([USER, DEVICE], [USER, "OLDDEVICE"], ["@alice:example.org", "ALICE"]);

    expect(call.otherMemberCount()).toBe(2);
  });

  it("reports member changes and a broken membership", async () => {
    const { call, session, errors, memberChanges } = setup();
    await call.join();
    const err = new Error("membership manager failed");

    session.setMembers(["@alice:example.org", "ALICE"]);
    session.emit(MatrixRTCSessionEvent.MembershipManagerError, err);

    expect(memberChanges()).toBe(1);
    expect(errors).toEqual([err]);
  });

  it("reports a lost LiveKit connection", async () => {
    const { call, publisher, errors } = setup();
    await call.join();
    const err = new Error("LiveKit disconnected");

    publisher.lose(err);

    expect(errors).toEqual([err]);
  });

  it("sends audio through the publisher", async () => {
    const { call, publisher } = setup();
    await call.join();
    const frame = new Int16Array(4);

    await call.sendFrame(frame);

    expect(publisher.frames).toEqual([frame]);
  });
});
