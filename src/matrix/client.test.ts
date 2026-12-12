import { MatrixError, type MatrixClient } from "matrix-js-sdk";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { setUpKeyBackup } from "./client.js";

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
