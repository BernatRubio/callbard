import "fake-indexeddb/auto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { createClient, type MatrixClient } from "matrix-js-sdk";
import { logger as sdkLogger } from "matrix-js-sdk/lib/logger.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CRYPTO_STORE_PREFIX, StateStore } from "./state.js";

let dir: string;
beforeAll(() => (sdkLogger as unknown as { setLevel(level: string): void }).setLevel("silent"));
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "callbard-state-"));
  restartProcess();
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** A new process starts with an empty IndexedDB. */
function restartProcess() {
  globalThis.indexedDB = new IDBFactory();
}

/** Opens the device's Rust crypto store, as the bot does, and returns the device's identity key. */
async function openDevice(deviceId = "DEV"): Promise<{ client: MatrixClient; identityKey: string }> {
  // Nothing listens there: the crypto store is all these tests need.
  const client = createClient({ baseUrl: "http://127.0.0.1:9", userId: "@bot:hs", deviceId, accessToken: "unused" });
  await client.initRustCrypto({ useIndexedDB: true, cryptoDatabasePrefix: CRYPTO_STORE_PREFIX });
  const keys = await client.getCrypto()!.getOwnDeviceKeys();
  return { client, identityKey: keys.curve25519 };
}

describe("StateStore crypto store", () => {
  it("brings back the device's keys after a restart", async () => {
    const before = await openDevice();
    await new StateStore(dir).saveCryptoStore("DEV");
    before.client.stopClient();

    restartProcess();
    expect(await new StateStore(dir).restoreCryptoStore("DEV")).toBe(true);
    const after = await openDevice();
    after.client.stopClient();

    expect(after.identityKey).toBe(before.identityKey);
  });

  it("gives a device new keys when nothing was saved", async () => {
    const before = await openDevice();
    before.client.stopClient();

    restartProcess();
    expect(await new StateStore(dir).restoreCryptoStore("DEV")).toBe(false);
    const after = await openDevice();
    after.client.stopClient();

    expect(after.identityKey).not.toBe(before.identityKey);
  });

  it("won't load another device's store", async () => {
    const device = await openDevice();
    await new StateStore(dir).saveCryptoStore("DEV");
    device.client.stopClient();

    restartProcess();
    expect(await new StateStore(dir).restoreCryptoStore("OTHER")).toBe(false);
  });

  it("restores object stores with indexes and both kinds of keys", async () => {
    const open = indexedDB.open(`${CRYPTO_STORE_PREFIX}::test`, 3);
    open.onupgradeneeded = () => {
      const inline = open.result.createObjectStore("inline", { keyPath: "id" });
      inline.createIndex("byName", "name", { unique: false });
      inline.put({ id: "a", name: "x", bytes: new Uint8Array([1, 2, 3]) });
      open.result.createObjectStore("outOfLine").put({ n: 1 }, ["compound", 2]);
    };
    const db = await done(open);
    db.close();
    await new StateStore(dir).saveCryptoStore("DEV");

    restartProcess();
    await new StateStore(dir).restoreCryptoStore("DEV");
    const restored = await done(indexedDB.open(`${CRYPTO_STORE_PREFIX}::test`));
    const tx = restored.transaction(["inline", "outOfLine"]);
    expect(restored.version).toBe(3);
    expect(await done(tx.objectStore("inline").index("byName").get("x"))).toEqual({
      id: "a",
      name: "x",
      bytes: new Uint8Array([1, 2, 3]),
    });
    expect(await done(tx.objectStore("outOfLine").get(["compound", 2]))).toEqual({ n: 1 });
    restored.close();
  });

  it("is readable only by the bot's user", async () => {
    const device = await openDevice();
    await new StateStore(dir).saveCryptoStore("DEV");
    device.client.stopClient();
    expect((await stat(join(dir, "crypto-store"))).mode & 0o777).toBe(0o600);
  });

  it("forgetting the device deletes its token and keys but keeps the recovery key", async () => {
    const store = new StateStore(dir);
    await store.save({ deviceId: "DEV", accessToken: "token" });
    await store.saveRecoveryKey("EsT0 recovery key");
    const device = await openDevice();
    await store.saveCryptoStore("DEV");
    device.client.stopClient();

    await store.forget();

    restartProcess();
    expect(await store.load()).toEqual({});
    expect(await store.restoreCryptoStore("DEV")).toBe(false);
    expect(await store.loadRecoveryKey()).toBe("EsT0 recovery key");
  });
});

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

describe("StateStore saves", () => {
  it("merges saves requested while one is under way", async () => {
    const store = new StateStore(dir);
    const first = store.saveCryptoStore("DEV");
    const second = store.saveCryptoStore("DEV");
    const third = store.saveCryptoStore("DEV");
    expect(third).toBe(second);
    await Promise.all([first, second, third]);
    expect(await store.restoreCryptoStore("DEV")).toBe(true);
  });
});
