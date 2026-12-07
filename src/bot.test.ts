import { EventEmitter } from "node:events";
import { MatrixEvent, RoomEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { DecryptionError, type CryptoBackend } from "matrix-js-sdk/lib/common-crypto/CryptoBackend.js";
import { DecryptionFailureCode } from "matrix-js-sdk/lib/crypto-api/index.js";
import { logger as sdkLogger } from "matrix-js-sdk/lib/logger.js";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MusicBot } from "./bot.js";
import type { Config } from "./config.js";
import { HELP_TEXT } from "./player/commands.js";

const ROOM_ID = "!room:hs";

/** Decrypts a message once its room key has arrived, like the SDK's crypto. */
class FakeCrypto {
  readonly bodies = new Map<string, string>();
  readonly keys = new Set<string>();

  async decryptEvent(event: MatrixEvent) {
    if (!this.keys.has(event.getId()!)) {
      throw new DecryptionError(
        DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID,
        "The sender's device has not sent us the keys for this message.",
      );
    }
    const content = { msgtype: "m.text", body: this.bodies.get(event.getId()!) };
    return { clearEvent: { type: "m.room.message", room_id: ROOM_ID, content } };
  }
}

/** The parts of MatrixClient the bot uses for messages. */
class FakeClient extends EventEmitter {
  readonly notices: string[] = [];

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
  async sendNotice(_roomId: string, body: string) {
    this.notices.push(body);
    return { event_id: "$reply" };
  }
}

const config: Config = {
  homeserverUrl: "https://hs",
  userId: "@bot:hs",
  password: "unused",
  recoveryKey: undefined,
  allowedInviters: [],
  dataDir: "unused",
  idleTimeoutMs: 300_000,
  defaultVolume: 60,
  ytdlpPath: "yt-dlp",
  ffmpegPath: "ffmpeg",
  logLevel: "error",
};

function setup() {
  const crypto = new FakeCrypto();
  const client = new FakeClient(crypto);
  const bot = new MusicBot(client as unknown as MatrixClient, config, pino({ level: "silent" }));
  bot.start();
  const room = { roomId: ROOM_ID } as Room;
  let ids = 0;

  /** A new encrypted message arrives in a sync. */
  const receive = (body: string, { keyArrived = true } = {}) => {
    const event = new MatrixEvent({
      type: "m.room.encrypted",
      event_id: `$${++ids}`,
      room_id: ROOM_ID,
      sender: "@u:hs",
      origin_server_ts: Date.now(),
      content: { algorithm: "m.megolm.v1.aes-sha2", sender_key: "k", session_id: "s", ciphertext: "c" },
    });
    crypto.bodies.set(event.getId()!, body);
    if (keyArrived) crypto.keys.add(event.getId()!);
    client.emit(RoomEvent.Timeline, event, room, false, false, { liveEvent: true });
    return event;
  };

  /** The message's room key arrives later, for example from the key backup, and the SDK decrypts it again. */
  const keyArrives = async (event: MatrixEvent) => {
    crypto.keys.add(event.getId()!);
    await event.attemptDecryption(crypto as unknown as CryptoBackend, { isRetry: true });
  };

  return { client, receive, keyArrives };
}

describe("encrypted commands", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // The SDK warns about every message it can't decrypt.
    (sdkLogger as unknown as { setLevel(level: string): void }).setLevel("silent");
  });
  afterEach(() => vi.useRealTimers());

  it("runs a command", async () => {
    const { client, receive } = setup();
    receive("!help");
    await vi.advanceTimersByTimeAsync(0);
    expect(client.notices).toEqual([HELP_TEXT]);
  });

  it("runs a command whose room key arrives after the message", async () => {
    const { client, receive, keyArrives } = setup();
    const message = receive("!help", { keyArrived: false });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(client.notices).toEqual([]);

    await keyArrives(message);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.notices).toEqual([HELP_TEXT]);
  });

  it("drops a command whose room key arrives a minute later", async () => {
    const { client, receive, keyArrives } = setup();
    const message = receive("!help", { keyArrived: false });
    await vi.advanceTimersByTimeAsync(60_000);

    await keyArrives(message);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.notices).toEqual([]);
  });
});
