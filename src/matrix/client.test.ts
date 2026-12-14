import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MatrixError, type MatrixClient } from "matrix-js-sdk";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../shared/config.js";
import { setUpKeyBackup, startBotClient } from "./client.js";
import { StateStore } from "./state.js";

/** Sets up the key backup against a server that answers the backup lookup with `lookup`. */
async function setUp(lookup: () => Promise<unknown>): Promise<string[]> {
  const did: string[] = [];
  const client = {
    http: { authedRequest: lookup },
    getCrypto: () => ({
      loadSessionBackupPrivateKeyFromSecretStorage: async () => void did.push("load key"),
      checkKeyBackupAndEnable: async () => void did.push("enable"),
      resetKeyBackup: async () => void did.push("reset"),
    }),
  };
  await setUpKeyBackup(client as unknown as MatrixClient, pino({ level: "silent" }));
  return did;
}

describe("setUpKeyBackup", () => {
  it("uses the account's key backup", async () => {
    expect(await setUp(async () => ({ version: "1" }))).toEqual(["load key", "enable"]);
  });

  it("creates a key backup if the account has none", async () => {
    const notFound = new MatrixError({ errcode: "M_NOT_FOUND", error: "No backup found" }, 404);
    expect(await setUp(() => Promise.reject(notFound))).toEqual(["reset"]);
  });

  // resetKeyBackup() deletes the account's existing backup.
  it.each([
    ["the network fails", new TypeError("fetch failed")],
    ["the server fails", new MatrixError({ errcode: "M_UNKNOWN", error: "Internal server error" }, 500)],
    ["the server limits requests", new MatrixError({ errcode: "M_LIMIT_EXCEEDED", error: "Too many requests" }, 429)],
  ])("never replaces the key backup when %s", async (_when, err) => {
    expect(await setUp(() => Promise.reject(err))).toEqual([]);
  });
});

describe("startBotClient", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the previous device's token when the homeserver can't be reached, to log it out on the next start", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "callbard-"));
    try {
      const previous = { deviceId: "OLD", accessToken: "token" };
      await new StateStore(dataDir).save(previous);
      const fetch = vi.fn(() => Promise.reject(new TypeError("fetch failed")));
      vi.stubGlobal("fetch", fetch);
      const cfg = loadConfig({
        MATRIX_HOMESERVER_URL: "https://hs.example",
        MATRIX_USER_ID: "@bot:hs.example",
        MATRIX_PASSWORD: "pw",
        DATA_DIR: dataDir,
      });

      await expect(startBotClient(cfg, pino({ level: "silent" }))).rejects.toThrow("fetch failed");

      expect(fetch).toHaveBeenCalledTimes(2); // the logout and the login
      expect(await new StateStore(dataDir).load()).toEqual(previous);
    } finally {
      await rm(dataDir, { recursive: true });
    }
  });
});
