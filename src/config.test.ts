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

  it("reports every invalid field", () => {
    expect(() => loadConfig({ MATRIX_USER_ID: "bot", ALLOWED_INVITERS: "nope", DEFAULT_VOLUME: "150" })).toThrow(
      /MATRIX_HOMESERVER_URL[\s\S]*MATRIX_USER_ID[\s\S]*MATRIX_PASSWORD/,
    );
  });
});
