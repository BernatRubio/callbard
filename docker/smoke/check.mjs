// Smoke test for a built Docker image: checks what the bot needs at runtime
// that unit tests can't see, such as system libraries, certificates and the
// custom ffmpeg build. Run it through docker/smoke-test.sh, which mounts this
// directory at /app/smoke so the image's packages resolve.
//
// It needs network access (for the TLS check), but no Matrix account.
import { spawn, execFileSync } from "node:child_process";
import { createReadStream, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import console from "node:console";
import process from "node:process";
import { Room } from "@livekit/rtc-node";
import { FFMPEG_ARGS, SAMPLE_RATE, CHANNELS } from "../dist/audio/pipeline.js";

const failures = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    console.log(`ok    ${name}${detail ? `: ${detail}` : ""}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : err}`);
  }
}

await check("runs as the node user (uid 1000)", () => {
  if (process.getuid() !== 1000) throw new Error(`uid is ${process.getuid()}`);
});

await check("data directory is writable", () => {
  writeFileSync("/app/data/.smoke-test", "ok");
  rmSync("/app/data/.smoke-test");
});

await check("yt-dlp runs", () => execFileSync("yt-dlp", ["--version"], { encoding: "utf8" }).trim());

// Each fixture is a 1 s stereo tone, in a format YouTube serves.
for (const fixture of ["tone.webm", "tone.m4a"]) {
  await check(`ffmpeg decodes ${fixture} with the bot's arguments`, async () => {
    const ffmpeg = spawn("ffmpeg", FFMPEG_ARGS);
    createReadStream(`/app/smoke/${fixture}`).pipe(ffmpeg.stdin);
    let bytes = 0;
    let stderr = "";
    ffmpeg.stdout.on("data", (chunk) => (bytes += chunk.length));
    ffmpeg.stderr.on("data", (chunk) => (stderr += chunk));
    const code = await new Promise((resolve) => ffmpeg.on("close", resolve));
    if (code !== 0) throw new Error(`exit code ${code}: ${stderr.trim()}`);
    const seconds = bytes / (SAMPLE_RATE * CHANNELS * 2);
    if (seconds < 0.9 || seconds > 1.1) throw new Error(`decoded ${seconds.toFixed(3)} s, expected ~1 s`);
    return `${seconds.toFixed(3)} s of PCM`;
  });
}

await check("matrix crypto WASM initialises", async () => {
  const require = createRequire(import.meta.resolve("matrix-js-sdk"));
  const wasm = await import(require.resolve("@matrix-org/matrix-sdk-crypto-wasm"));
  await wasm.initAsync();
});

// The bot keeps its device across restarts (ADR-0005): its crypto store lives
// in fake-indexeddb and is saved to the data directory. Save it, start over
// with an empty IndexedDB, load it, and check the device has the same keys.
await check("device keys survive a restart", async () => {
  await import("fake-indexeddb/auto");
  const { IDBFactory } = await import("fake-indexeddb");
  const { createClient } = await import("matrix-js-sdk");
  const { logger } = await import("matrix-js-sdk/lib/logger.js");
  const { CRYPTO_STORE_PREFIX, StateStore } = await import("../dist/matrix/state.js");
  logger.setLevel("silent");
  // The SDK reports its failed requests to the unreachable homeserver on the console.
  const sdkConsole = globalThis.console;
  const quiet = () => {};
  globalThis.console = { ...sdkConsole, log: quiet, info: quiet, warn: quiet, error: quiet, debug: quiet };
  const dir = mkdtempSync(join(tmpdir(), "callbard-smoke-"));
  const identityKey = async () => {
    const client = createClient({ baseUrl: "http://127.0.0.1:9", userId: "@smoke:example.org", deviceId: "SMOKE", accessToken: "x" });
    await client.initRustCrypto({ useIndexedDB: true, cryptoDatabasePrefix: CRYPTO_STORE_PREFIX });
    const key = (await client.getCrypto().getOwnDeviceKeys()).curve25519;
    client.stopClient();
    return key;
  };
  try {
    const before = await identityKey();
    await new StateStore(dir).saveCryptoStore("SMOKE");
    globalThis.indexedDB = new IDBFactory();
    if (!(await new StateStore(dir).restoreCryptoStore("SMOKE"))) throw new Error("nothing was saved");
    const after = await identityKey();
    if (after !== before) throw new Error("the device came back with different keys");
  } finally {
    globalThis.console = sdkConsole;
    rmSync(dir, { recursive: true, force: true });
  }
});

// rtc-node's native library verifies TLS with the system's root certificates
// (0.1.3 shipped without them and couldn't join calls). github.com isn't a
// LiveKit server, so an HTTP error means the TLS handshake worked.
await check("rtc-node connects over TLS", async () => {
  const room = new Room();
  try {
    await room.connect("wss://github.com", "not-a-token", { autoSubscribe: false });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/client error: \d{3}/.test(message)) return "TLS ok, got an HTTP error as expected";
    throw new Error(message.slice(0, 200), { cause: err });
  }
  throw new Error("connected to a server that isn't LiveKit");
});

if (failures.length > 0) {
  console.log(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
process.exit(0); // rtc-node keeps the event loop alive
