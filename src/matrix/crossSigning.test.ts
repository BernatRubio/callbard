import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "matrix-js-sdk";
import type { Logger as SdkLogger } from "matrix-js-sdk/lib/logger.js";
import { pino } from "pino";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadConfig } from "../shared/config.js";
import { setUpCrossSigning } from "./client.js";
import { StateStore } from "./state.js";

const BOT = "@bot:hs";
const log = pino({ level: "silent" });
const sdkLog: SdkLogger = Object.assign(pino({ level: "silent" }), { getChild: () => sdkLog });

/** The parts of a homeserver that keep an account's cross-signing keys and secret storage. */
class FakeHomeserver {
  /** Public cross-signing keys, as /keys/query returns them. */
  published: Record<string, unknown> | undefined;
  private readonly accountData = new Map<string, unknown>();
  requests = 0;

  /** Answers requests, except that it goes silent after `answered` of them and calls `onSilent`. */
  fetch(answered: number, onSilent: () => void): typeof fetch {
    let left = answered;
    return async (input, init) => {
      if (left-- <= 0) {
        onSilent();
        return new Promise(() => {});
      }
      this.requests++;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const [status, reply] = this.answer(init?.method ?? "GET", new URL(String(input)).pathname, body);
      return Response.json(reply, { status });
    };
  }

  private answer(method: string, path: string, body: Record<string, unknown>): [number, unknown] {
    const notFound: [number, unknown] = [404, { errcode: "M_NOT_FOUND", error: "Not found" }];
    const type = path.split("/account_data/")[1];
    if (type) {
      if (method === "GET") return this.accountData.has(type) ? [200, this.accountData.get(type)] : notFound;
      this.accountData.set(type, body);
      return [200, {}];
    }
    if (path.endsWith("/keys/query")) return [200, { device_keys: { [BOT]: {} }, ...this.published }];
    if (path.endsWith("/keys/upload")) return [200, { one_time_key_counts: {} }];
    if (path.endsWith("/keys/signatures/upload")) return [200, { failures: {} }];
    if (path.endsWith("/keys/device_signing/upload")) {
      const auth = body.auth as { password?: string } | undefined;
      if (auth?.password !== "pw") return [401, { session: "s", flows: [{ stages: ["m.login.password"] }] }];
      this.published = {
        master_keys: { [BOT]: body.master_key },
        self_signing_keys: { [BOT]: body.self_signing_key },
        user_signing_keys: { [BOT]: body.user_signing_key },
      };
      return [200, {}];
    }
    return notFound;
  }
}

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "callbard-"));
});
afterEach(() => rm(dataDir, { recursive: true }));

let devices = 0;

/** Sets up cross-signing as a new device. Returns false if the bot was stopped after `answered` requests. */
async function start(server: FakeHomeserver, dir: string, answered = Infinity): Promise<boolean> {
  const stopped = Promise.withResolvers<false>();
  let key: Uint8Array<ArrayBuffer> | undefined;
  const client = createClient({
    baseUrl: "https://hs",
    userId: BOT,
    deviceId: `DEVICE${++devices}`,
    accessToken: "token",
    logger: sdkLog,
    fetchFn: server.fetch(answered, () => stopped.resolve(false)),
    cryptoCallbacks: { getSecretStorageKey: async ({ keys }) => (key ? [Object.keys(keys)[0]!, key] : null) },
  });
  await client.initRustCrypto({ useIndexedDB: false });
  const cfg = loadConfig({ MATRIX_HOMESERVER_URL: "https://hs", MATRIX_USER_ID: BOT, MATRIX_PASSWORD: "pw" });
  const setUp = setUpCrossSigning(client, cfg, new StateStore(dir), (k) => (key = k), log).then(() => true);
  return Promise.race([setUp, stopped.promise]);
}

// Each start takes a second, which the SDK waits for newer device lists: try every point to stop at once.
it("recovers on the next start from a first run stopped at any request", { timeout: 30_000 }, async () => {
  const uninterrupted = new FakeHomeserver();
  await start(uninterrupted, join(dataDir, "uninterrupted"));
  expect(uninterrupted.published).toBeDefined();

  const stopAt = async (answered: number) => {
    const server = new FakeHomeserver();
    const dir = join(dataDir, String(answered));
    await start(server, dir, answered);
    await start(server, dir);
    const { published } = server;
    // A later start signs its device with the same keys, which it unlocks with the saved recovery key.
    await start(server, dir);
    if (!published || server.published !== published) throw new Error("the account's keys weren't kept");
  };
  const results = await Promise.allSettled(Array.from({ length: uninterrupted.requests }, (_, n) => stopAt(n)));
  const failures = results.flatMap((r, n) => (r.status === "rejected" ? [`after ${n} requests: ${r.reason}`] : []));
  expect(failures).toEqual([]);
});
