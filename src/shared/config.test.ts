import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const base = {
  MATRIX_HOMESERVER_URL: "https://matrix-client.matrix.org/",
  MATRIX_USER_ID: "@bot:matrix.org",
  MATRIX_PASSWORD: "pw",
};

describe("loadConfig", () => {
  it("applies defaults and normalises values", () => {
    const cfg = loadConfig({ ...base, ALLOWED_INVITERS: " @a:matrix.org, @b:example.org ,", MATRIX_RECOVERY_KEY: "  " });
    expect(cfg.homeserverUrl).toBe("https://matrix-client.matrix.org");
    expect(cfg.allowedInviters).toEqual(["@a:matrix.org", "@b:example.org"]);
    expect(cfg.recoveryKey).toBeUndefined();
    expect(cfg.idleTimeoutMs).toBe(300_000);
    expect(cfg.defaultVolume).toBe(60);
  });

  it("uses the default for a setting left empty", () => {
    const cfg = loadConfig({ ...base, DEFAULT_VOLUME: "", IDLE_TIMEOUT_SECONDS: " ", YTDLP_PATH: "" });
    expect(cfg.defaultVolume).toBe(60);
    expect(cfg.idleTimeoutMs).toBe(300_000);
    expect(cfg.ytdlpPath).toBe("yt-dlp");
  });

  it("sends audio twice unless told not to, and rejects a value it doesn't understand", () => {
    expect(loadConfig({ ...base, SEND_AUDIO_TWICE: "" }).sendTwice).toBe(true);
    expect(loadConfig({ ...base, SEND_AUDIO_TWICE: "false" }).sendTwice).toBe(false);
    expect(() => loadConfig({ ...base, SEND_AUDIO_TWICE: "40ms" })).toThrow(/SEND_AUDIO_TWICE/);
  });

  it("rejects an idle timeout too long for a timer, which would fire at once", () => {
    expect(loadConfig({ ...base, IDLE_TIMEOUT_SECONDS: "2147483" }).idleTimeoutMs).toBeLessThan(2 ** 31);
    expect(() => loadConfig({ ...base, IDLE_TIMEOUT_SECONDS: "2147484" })).toThrow(/IDLE_TIMEOUT_SECONDS/);
  });

  it("reports every invalid field", () => {
    expect(() => loadConfig({ MATRIX_USER_ID: "bot", ALLOWED_INVITERS: "nope", DEFAULT_VOLUME: "150" })).toThrow(
      /MATRIX_HOMESERVER_URL[\s\S]*MATRIX_USER_ID[\s\S]*MATRIX_PASSWORD/,
    );
  });
});
