import { HttpApiEvent } from "matrix-js-sdk";
import { startDecoder } from "./audio/pipeline.js";
import { resolveTracks } from "./audio/youtube.js";
import { MusicBot } from "./bot.js";
import { clearStaleCallMemberships } from "./call/cleanup.js";
import { openCallSession } from "./call/rtcSession.js";
import { loadConfig } from "./shared/config.js";
import { createLogger } from "./shared/logger.js";
import { startBotClient } from "./matrix/client.js";
import { handleInvites } from "./matrix/invites.js";
import { Player } from "./player/player.js";

const cfg = loadConfig();
const log = createLogger(cfg.logLevel);

process.on("unhandledRejection", (err) => log.error({ err }, "unhandled promise rejection"));

const matrix = await startBotClient(cfg, log).catch((err: unknown) => {
  log.fatal({ err }, "could not start");
  process.exit(1);
});

let stopping = false;
// The SDK stops syncing for good, for example when someone signs the bot's device out in Element. Exit, so
// that Docker or systemd starts the bot again as a new device.
matrix.client.on(HttpApiEvent.SessionLoggedOut, () => {
  if (stopping) return;
  log.fatal("the homeserver logged this device out; exiting");
  process.exit(1);
});

handleInvites(matrix.client, cfg.allowedInviters, log);
await clearStaleCallMemberships(matrix.client, log);

const bot = new MusicBot(
  matrix.client,
  (room, announce) => {
    const roomLog = log.child({ roomId: room.roomId });
    return new Player({
      openCall: () => openCallSession(matrix.client, room, cfg.sendTwice, roomLog),
      resolveTracks: (query) => resolveTracks(query, cfg.ytdlpPath),
      startDecoder: (url) => startDecoder(url, cfg.ytdlpPath, cfg.ffmpegPath),
      announce,
      idleTimeoutMs: cfg.idleTimeoutMs,
      defaultVolume: cfg.defaultVolume,
      log: roomLog,
    });
  },
  log,
);
bot.start();
log.info("callbard ready");

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "shutting down");
  // Leave calls and log out within systemd's stop timeout, then exit regardless.
  setTimeout(() => process.exit(1), 20_000).unref();
  await bot.stop();
  await matrix.shutdown();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
