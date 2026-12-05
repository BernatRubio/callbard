import { MusicBot } from "./bot.js";
import { clearStaleCallMemberships } from "./call/cleanup.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { startBotClient } from "./matrix/client.js";
import { handleInvites } from "./matrix/invites.js";

const cfg = loadConfig();
const log = createLogger(cfg.logLevel);

process.on("unhandledRejection", (err) => log.error({ err }, "unhandled promise rejection"));

const matrix = await startBotClient(cfg, log).catch((err: unknown) => {
  log.fatal({ err }, "could not start");
  process.exit(1);
});
handleInvites(matrix.client, cfg.allowedInviters, log);
await clearStaleCallMemberships(matrix.client, log);

const bot = new MusicBot(matrix.client, cfg, log);
bot.start();
log.info("callbard ready");

let stopping = false;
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
