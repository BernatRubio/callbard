import { pino, type Logger } from "pino";
import { logger as sdkLogger } from "matrix-js-sdk/lib/logger.js";

export type { Logger };

export function createLogger(level: string): Logger {
  // matrix-js-sdk's logger is a loglevel instance; its type omits setLevel.
  // The SDK logs every HTTP request at debug level, so keep it at warn unless we are tracing.
  (sdkLogger as unknown as { setLevel(level: string): void }).setLevel(level === "trace" ? "debug" : "warn");
  return pino({ level, base: undefined, timestamp: pino.stdTimeFunctions.isoTime });
}
