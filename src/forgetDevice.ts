/**
 * Logs the bot's device out and deletes its saved access token and keys, so the next start makes a new device.
 * Stop the bot first: a running bot would save the device's keys again. The recovery key is kept.
 *
 *   pnpm forget-device
 */
import { createClient, MatrixError } from "matrix-js-sdk";
import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { StateStore } from "./matrix/state.js";

const cfg = loadConfig();
const log = createLogger(cfg.logLevel);
const store = new StateStore(cfg.dataDir);
const { deviceId, accessToken } = await store.load();

if (accessToken) {
  try {
    await createClient({ baseUrl: cfg.homeserverUrl, accessToken }).logout();
    log.info({ deviceId }, "logged the device out");
  } catch (err) {
    if (!(err instanceof MatrixError && err.httpStatus === 401)) {
      log.fatal({ err, deviceId }, "could not log the device out; nothing was deleted");
      process.exit(1);
    }
    log.info({ deviceId }, "the device was already logged out");
  }
}
await store.forget();
log.info("deleted the device's saved state; the next start makes a new device");
