import { z } from "zod";

const matrixUserId = z.string().regex(/^@[^:]+:.+$/, "must be a Matrix user ID like @name:server");

const schema = z
  .object({
    MATRIX_HOMESERVER_URL: z.url(),
    MATRIX_USER_ID: matrixUserId,
    MATRIX_PASSWORD: z.string().min(1),
    MATRIX_RECOVERY_KEY: z.string().trim().optional(),
    ALLOWED_INVITERS: z
      .string()
      .default("")
      .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean))
      .pipe(z.array(matrixUserId)),
    DATA_DIR: z.string().default("./data"),
    IDLE_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(300),
    DEFAULT_VOLUME: z.coerce.number().int().min(0).max(100).default(60),
    YTDLP_PATH: z.string().default("yt-dlp"),
    FFMPEG_PATH: z.string().default("ffmpeg"),
    LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
  })
  .transform((e) => ({
    homeserverUrl: e.MATRIX_HOMESERVER_URL.replace(/\/+$/, ""),
    userId: e.MATRIX_USER_ID,
    password: e.MATRIX_PASSWORD,
    recoveryKey: e.MATRIX_RECOVERY_KEY || undefined, // left empty in .env on the first run
    allowedInviters: e.ALLOWED_INVITERS,
    dataDir: e.DATA_DIR,
    idleTimeoutMs: e.IDLE_TIMEOUT_SECONDS * 1000,
    defaultVolume: e.DEFAULT_VOLUME,
    ytdlpPath: e.YTDLP_PATH,
    ffmpegPath: e.FFMPEG_PATH,
    logLevel: e.LOG_LEVEL,
  }));

export type Config = z.output<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration (check your .env):\n${issues}`);
  }
  return result.data;
}
