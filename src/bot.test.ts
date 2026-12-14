import { EventEmitter } from "node:events";
import { MatrixEvent, RoomEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { DecryptionError, type CryptoBackend } from "matrix-js-sdk/lib/common-crypto/CryptoBackend.js";
import { DecryptionFailureCode } from "matrix-js-sdk/lib/crypto-api/index.js";
import { logger as sdkLogger } from "matrix-js-sdk/lib/logger.js";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MusicBot } from "./bot.js";
import type { Command } from "./player/commands.js";

const ROOM_A = "!a:hs";
const ROOM_B = "!b:hs";

/** Decrypts a message once its room key has arrived, like the SDK's crypto. */
class FakeCrypto {
  readonly contents = new Map<string, object>();
  readonly keys = new Set<string>();

  async decryptEvent(event: MatrixEvent) {
    if (!this.keys.has(event.getId()!)) {
      throw new DecryptionError(
        DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID,
        "The sender's device has not sent us the keys for this message.",
      );
    }
    const content = this.contents.get(event.getId()!);
    return { clearEvent: { type: "m.room.message", room_id: event.getRoomId(), content } };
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

/** Records the commands it runs and replies "ran <name>", or throws once told to fail. */
class FakePlayer {
  readonly ran: { command: Command; sender: string }[] = [];
  stopped = false;
  failWith: string | undefined;

  constructor(
    readonly room: Room,
    readonly announce: (text: string) => void,
  ) {}
  async run(command: Command, sender: string) {
    this.ran.push({ command, sender });
    if (this.failWith) throw new Error(this.failWith);
    return `ran ${command.name}`;
  }
  async stop() {
    this.stopped = true;
  }
}

function setup() {
  const crypto = new FakeCrypto();
  const client = new FakeClient(crypto);
  const players: FakePlayer[] = [];
  const bot = new MusicBot(
    client as unknown as MatrixClient,
    (room, announce) => {
      const player = new FakePlayer(room, announce);
      players.push(player);
      return player;
    },
    pino({ level: "silent" }),
  );
  bot.start();
  const rooms = new Map([ROOM_A, ROOM_B].map((roomId) => [roomId, { roomId } as Room]));
  let ids = 0;

  /** A new encrypted message arrives in a sync. */
  const receive = (body: string, { room = ROOM_A, keyArrived = true, sentAt = Date.now(), edit = false } = {}) => {
    const event = new MatrixEvent({
      type: "m.room.encrypted",
      event_id: `$${++ids}`,
      room_id: room,
      sender: "@u:hs",
      origin_server_ts: sentAt,
      content: { algorithm: "m.megolm.v1.aes-sha2", sender_key: "k", session_id: "s", ciphertext: "c" },
    });
    const relation = edit && { "m.relates_to": { rel_type: "m.replace", event_id: "$original" } };
    crypto.contents.set(event.getId()!, { msgtype: "m.text", body, ...relation });
    if (keyArrived) crypto.keys.add(event.getId()!);
    client.emit(RoomEvent.Timeline, event, rooms.get(room), false, false, { liveEvent: true });
    return event;
  };

  /** The message's room key arrives later, for example from the key backup, and the SDK decrypts it again. */
  const keyArrives = async (event: MatrixEvent) => {
    crypto.keys.add(event.getId()!);
    await event.attemptDecryption(crypto as unknown as CryptoBackend, { isRetry: true });
  };

  /** The bot's own membership of a room changes, for example because it was kicked. */
  const myMembership = (room: string, membership: string) => {
    client.emit(RoomEvent.MyMembership, rooms.get(room), membership);
  };

  return { bot, client, players, receive, keyArrives, myMembership };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // The SDK warns about every message it can't decrypt.
  (sdkLogger as unknown as { setLevel(level: string): void }).setLevel("silent");
});
afterEach(() => vi.useRealTimers());

describe("encrypted commands", () => {
  it("runs a command", async () => {
    const { client, players, receive } = setup();
    receive("!help");
    await vi.advanceTimersByTimeAsync(0);
    expect(players[0]!.ran).toEqual([{ command: { name: "help" }, sender: "@u:hs" }]);
    expect(client.notices).toEqual([{ roomId: ROOM_A, body: "ran help" }]);
  });

  it("runs a command whose room key arrives after the message", async () => {
    const { client, players, receive, keyArrives } = setup();
    const message = receive("!help", { keyArrived: false });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(players).toEqual([]);

    await keyArrives(message);
    await vi.advanceTimersByTimeAsync(0);
    expect(players[0]!.ran).toEqual([{ command: { name: "help" }, sender: "@u:hs" }]);
    expect(client.notices).toEqual([{ roomId: ROOM_A, body: "ran help" }]);
  });

  it("drops a command whose room key arrives a minute later", async () => {
    const { client, players, receive, keyArrives } = setup();
    const message = receive("!help", { keyArrived: false });
    await vi.advanceTimersByTimeAsync(60_000);

    await keyArrives(message);
    await vi.advanceTimersByTimeAsync(0);
    expect(players).toEqual([]);
    expect(client.notices).toEqual([]);
  });
});

describe("messages it ignores", () => {
  it("doesn't run commands sent before it started, as in the history of a room it has just joined", async () => {
    const { client, players, receive } = setup();
    receive("!play song", { sentAt: Date.now() - 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(players).toEqual([]);
    expect(client.notices).toEqual([]);
  });

  it("doesn't run a command again when its message is edited", async () => {
    const { client, players, receive } = setup();
    receive("!play song", { edit: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(players).toEqual([]);
    expect(client.notices).toEqual([]);
  });
});

describe("players", () => {
  it("gives each room its own player", async () => {
    const { client, players, receive } = setup();
    receive("!np", { room: ROOM_A });
    receive("!skip", { room: ROOM_B });
    receive("!queue", { room: ROOM_A });
    await vi.advanceTimersByTimeAsync(0);

    expect(players.map((p) => p.room.roomId)).toEqual([ROOM_A, ROOM_B]);
    expect(players[0]!.ran.map((r) => r.command.name)).toEqual(["np", "queue"]);
    expect(players[1]!.ran.map((r) => r.command.name)).toEqual(["skip"]);
    expect(client.notices).toEqual([
      { roomId: ROOM_A, body: "ran np" },
      { roomId: ROOM_B, body: "ran skip" },
      { roomId: ROOM_A, body: "ran queue" },
    ]);
  });

  it("sends a player's announcements to its room", async () => {
    const { client, players, receive } = setup();
    receive("!np", { room: ROOM_B });
    await vi.advanceTimersByTimeAsync(0);

    players[0]!.announce("Now playing: a song");
    expect(client.notices).toContainEqual({ roomId: ROOM_B, body: "Now playing: a song" });
  });

  it("replies with the error when a command fails", async () => {
    const { client, players, receive } = setup();
    receive("!np");
    await vi.advanceTimersByTimeAsync(0);
    players[0]!.failWith = "yt-dlp is not installed";

    receive("!play song");
    await vi.advanceTimersByTimeAsync(0);
    expect(client.notices.at(-1)).toEqual({ roomId: ROOM_A, body: "Something went wrong: yt-dlp is not installed" });
  });

  it.each(["leave", "ban"])("stops a room's player on %s and keeps it for the next command", async (membership) => {
    // The Player's call connection makes a later join wait until the call it left has left.
    const { players, receive, myMembership } = setup();
    receive("!np", { room: ROOM_A });
    receive("!np", { room: ROOM_B });
    await vi.advanceTimersByTimeAsync(0);

    myMembership(ROOM_A, membership);
    expect(players.map((p) => p.stopped)).toEqual([true, false]);

    receive("!queue", { room: ROOM_A });
    await vi.advanceTimersByTimeAsync(0);
    expect(players).toHaveLength(2);
    expect(players[0]!.ran.map((r) => r.command.name)).toEqual(["np", "queue"]);
  });

  it("stop() stops every room's player", async () => {
    const { bot, players, receive } = setup();
    receive("!np", { room: ROOM_A });
    receive("!np", { room: ROOM_B });
    await vi.advanceTimersByTimeAsync(0);

    await bot.stop();
    expect(players.map((p) => p.stopped)).toEqual([true, true]);
  });
});
