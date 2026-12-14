// Smoke test for a built Docker image: checks what the bot needs at runtime
// that unit tests can't see, such as system libraries, certificates and the
// custom ffmpeg build. Run it through docker/smoke-test.sh, which mounts this
// directory at /app/smoke so the image's packages resolve.
//
// It needs network access (for the TLS checks), but no Matrix account.
import { spawn, execFileSync } from "node:child_process";
import { createReadStream, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import console from "node:console";
import process from "node:process";
import { Room } from "@livekit/rtc-node";
import { startMediaRelay } from "../dist/call/mediaRelay.js";
import { FFMPEG_ARGS, FRAME_MS, SAMPLE_RATE, CHANNELS, startDecoder } from "../dist/audio/pipeline.js";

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

// yt-dlp downloads live streams with ffmpeg, so ffmpeg needs HTTP and HLS. The
// fixture is 1 s of video and tone, as YouTube serves live streams.
await check("a live stream plays", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/live.ts") return createReadStream("/app/smoke/live.mpegts").pipe(res);
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.end("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\nlive.ts\n#EXT-X-ENDLIST\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/live.m3u8`;
  const info = "/tmp/live.info.json";
  const format = { format_id: "91", url, ext: "mp4", protocol: "m3u8_native", vcodec: "h264", acodec: "aac" };
  writeFileSync(
    info,
    JSON.stringify({ id: "live", title: "live", extractor: "youtube", webpage_url: url, is_live: true, formats: [format] }),
  );
  try {
    let frames = 0;
    // In place of a YouTube link, yt-dlp gets a live video it has already looked up.
    for await (const _ of startDecoder(`--load-info-json=${info}`, "yt-dlp", "ffmpeg").frames) frames++;
    const seconds = (frames * FRAME_MS) / 1000;
    if (seconds < 0.9 || seconds > 1.1) throw new Error(`decoded ${seconds.toFixed(3)} s, expected ~1 s`);
    return `${seconds.toFixed(3)} s of PCM`;
  } finally {
    server.close();
    rmSync(info);
  }
});

// github.com serves a web page, so ffmpeg rejecting the data means the TLS handshake worked.
await check("ffmpeg connects over TLS", async () => {
  const ffmpeg = spawn("ffmpeg", ["-hide_banner", "-i", "https://github.com", "-f", "s16le", "pipe:1"]);
  let stderr = "";
  ffmpeg.stderr.on("data", (chunk) => (stderr += chunk));
  await new Promise((resolve) => ffmpeg.on("close", resolve));
  if (!stderr.includes("Invalid data found")) throw new Error(stderr.trim());
});

await check("matrix crypto WASM initialises", async () => {
  const require = createRequire(import.meta.resolve("matrix-js-sdk"));
  const wasm = await import(require.resolve("@matrix-org/matrix-sdk-crypto-wasm"));
  await wasm.initAsync();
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

await check("media relay starts", async () => {
  const relay = await startMediaRelay(() => {});
  await relay.close();
});

if (failures.length > 0) {
  console.log(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
process.exit(0); // rtc-node keeps the event loop alive
