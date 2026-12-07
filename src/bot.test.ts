import { EventEmitter } from "node:events";
import { MatrixEvent, RoomEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { DecryptionError, type CryptoBackend } from "matrix-js-sdk/lib/common-crypto/CryptoBackend.js";
import { DecryptionFailureCode } from "matrix-js-sdk/lib/crypto-api/index.js";
import { logger as sdkLogger } from "matrix-js-sdk/lib/logger.js";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MusicBot, type MakePlayer } from "./bot.js";
import { HELP_TEXT } from "./player/commands.js";
import { FakeCall, FakeDecoder, lookUp } from "./player/fakes.test-support.js";
import { Player } from "./player/player.js";

const ROOM_A = "!a:hs";
const ROOM_B = "!b:hs";
const silent = pino({ level: "silent" });

/** Decrypts a message once its room key has arrived, like the SDK's crypto. */
class FakeCrypto {
  readonly messages = new Map<string, { roomId: string; body: string }>();
  readonly keys = new Set<string>();

  async decryptEvent(event: MatrixEvent) {
    if (!this.keys.has(event.getId()!)) {
      throw new DecryptionError(
        DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID,
        "The sender's device has not sent us the keys for this message.",
      );
    }
    const { roomId, body } = this.messages.get(event.getId()!)!;
    return { clearEvent: { type: "m.room.message", room_id: roomId, content: { msgtype: "m.text", body } } };
  }
}

/** The parts of MatrixClient the bot uses for messages. */
class FakeClient extends EventEmitter {
  readonly notices: { roomId: string; body: string }[] = [];

  constructor(private readonly crypto: FakeCrypto) {
    super();
  }
  getUserId() {
    return "@bot:hs";
  }
  decryptEventIfNeeded(event: MatrixEvent): Promise<void> {
    if (event.shouldAttemptDecryption()) void event.attemptDecryption(this.crypto as unknown as CryptoBackend);
    return event.getDecryptionPromise() ?? Promise.resolve();
  }
  async sendNotice(roomId: string, body: string) {
    this.notices.push({ roomId, body });
    return { event_id: "$reply" };
  }
}

function setup() {
  const crypto = new FakeCrypto();
  const client = new FakeClient(crypto);
  const callsByRoom = new Map<string, FakeCall[]>();
  const makePlayer: MakePlayer = (room, announce) =>
    new Player({
      openCall: () => {
        const calls = callsByRoom.get(room.roomId) ?? [];
        callsByRoom.set(room.roomId, calls);
        const call = new FakeCall(calls.length, [], false);
        calls.push(call);
        return call;
      },
      resolveTracks: async (query) => {
        if (query === "broken") throw new Error('yt-dlp could not resolve "broken": HTTP Error 429');
        return lookUp(query);
      },
      startDecoder: () => new FakeDecoder(),
      announce,
      idleTimeoutMs: 300_000,
      defaultVolume: 60,
      log: silent,
    });
  const bot = new MusicBot(client as unknown as MatrixClient, makePlayer, silent);
  bot.start();
  const rooms = new Map<string, Room>();
  const roomFor = (roomId: string) => {
    if (!rooms.has(roomId)) rooms.set(roomId, { roomId } as Room);
    return rooms.get(roomId)!;
  };
  let ids = 0;

  /** A new encrypted message arrives in a sync. */
  const receive = (body: string, { room = ROOM_A, keyArrived = true, sentAt = Date.now() } = {}) => {
    const event = new MatrixEvent({
      type: "m.room.encrypted",
      event_id: `$${++ids}`,
      room_id: room,
      sender: "@u:hs",
      origin_server_ts: sentAt,
      content: { algorithm: "m.megolm.v1.aes-sha2", sender_key: "k", session_id: "s", ciphertext: "c" },
    });
    crypto.messages.set(event.getId()!, { roomId: room, body });
    if (keyArrived) crypto.keys.add(event.getId()!);
    client.emit(RoomEvent.Timeline, event, roomFor(room), false, false, { liveEvent: true });
    return event;
  };

  /** The message's room key arrives later, for example from the key backup, and the SDK decrypts it again. */
  const keyArrives = async (event: MatrixEvent) => {
    crypto.keys.add(event.getId()!);
    await event.attemptDecryption(crypto as unknown as CryptoBackend, { isRetry: true });
  };

  /** The bot's own membership of the room changes, for example when it is kicked or banned. */
  const membershipChanges = (membership: string, room = ROOM_A) =>
    client.emit(RoomEvent.MyMembership, roomFor(room), membership);

  /** The replies and announcements the bot sent to the room. */
  const notices = (room = ROOM_A) => client.notices.filter((n) => n.roomId === room).map((n) => n.body);
  const calls = (room = ROOM_A) => callsByRoom.get(room) ?? [];

  return { receive, keyArrives, membershipChanges, notices, calls };
}

/** Lets the bot and its Players finish what the last message started. */
const settle = async () => {
  await vi.advanceTimersByTimeAsync(0);
  await new Promise((resolve) => setImmediate(resolve));
};

describe("encrypted commands", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // The SDK warns about every message it can't decrypt.
    (sdkLogger as unknown as { setLevel(level: string): void }).setLevel("silent");
  });
  afterEach(() => vi.useRealTimers());

  it("runs a command", async () => {
    const { notices, receive } = setup();
    receive("!help");
    await vi.advanceTimersByTimeAsync(0);
    expect(notices()).toEqual([HELP_TEXT]);
  });

  it("runs a command whose room key arrives after the message", async () => {
    const { notices, receive, keyArrives } = setup();
    const message = receive("!help", { keyArrived: false });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(notices()).toEqual([]);

    await keyArrives(message);
    await vi.advanceTimersByTimeAsync(0);
    expect(notices()).toEqual([HELP_TEXT]);
  });

  it("drops a command whose room key arrives a minute later", async () => {
    const { notices, receive, keyArrives } = setup();
    const message = receive("!help", { keyArrived: false });
    await vi.advanceTimersByTimeAsync(60_000);

    await keyArrives(message);
    await vi.advanceTimersByTimeAsync(0);
    expect(notices()).toEqual([]);
  });
});

describe("rooms", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("plays a !play in the room's call and posts the replies and announcements there", async () => {
    const { receive, notices, calls } = setup();
    receive("!play a");
    await settle();
    receive("!play b");
    await settle();
    expect(calls()[0]!.joined).toBe(true);
    expect(notices()).toEqual(["Now playing: a", "Queued b at position 1."]);
  });

  it("gives each room its own player", async () => {
    const { receive, notices, calls } = setup();
    receive("!play a", { room: ROOM_A });
    receive("!play b", { room: ROOM_B });
    await settle();
    receive("!stop", { room: ROOM_A });
    await settle();
    expect(calls(ROOM_A)[0]!.left).toBe(true);
    expect(calls(ROOM_B)[0]!.left).toBe(false);
    expect(notices(ROOM_A)).toEqual(["Now playing: a", "Stopped and left the call."]);
    expect(notices(ROOM_B)).toEqual(["Now playing: b"]);
  });

  it.each(["leave", "ban"])("leaves the call when the bot's membership becomes %s", async (membership) => {
    const { receive, membershipChanges, calls } = setup();
    receive("!play a");
    await settle();
    membershipChanges(membership);
    await settle();
    expect(calls()[0]!.left).toBe(true);
  });

  it("ignores commands sent before it started, such as while it was stopped", async () => {
    const { receive, notices, calls } = setup();
    receive("!play a", { sentAt: Date.now() - 60_000 });
    await settle();
    expect(notices()).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it("says when a command went wrong", async () => {
    const { receive, notices } = setup();
    receive("!play broken");
    await settle();
    expect(notices()).toEqual(['Something went wrong: yt-dlp could not resolve "broken": HTTP Error 429']);
  });
});
