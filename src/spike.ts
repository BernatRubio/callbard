/**
 * Milestone 1 test: join the call in one encrypted room and play a 440 Hz tone with E2EE.
 * Proves headless MatrixRTC + the rtc-node setKey patch work with Element Call.
 *
 *   pnpm build && pnpm spike '!roomid:matrix.org'
 */
import { AudioFrame, AudioSource } from "@livekit/rtc-node";
import { KnownMembership } from "matrix-js-sdk";
import { CallSession } from "./call/rtcSession.js";
import { CHANNELS, SAMPLE_RATE } from "./audio/pipeline.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { startBotClient } from "./matrix/client.js";
import { handleInvites } from "./matrix/invites.js";

const roomId = process.argv[2];
if (!roomId) {
  console.error("usage: pnpm spike <room id>");
  process.exit(2);
}

const cfg = loadConfig();
const log = createLogger(cfg.logLevel === "info" ? "debug" : cfg.logLevel);
const bot = await startBotClient(cfg, log);
handleInvites(bot.client, cfg.allowedInviters, log);

const room = await waitForJoinedRoom(roomId);
const source = new AudioSource(SAMPLE_RATE, CHANNELS);
const call = new CallSession(bot.client, room, log);
await call.join(source);
log.info("playing a 440 Hz tone; press Ctrl+C to stop");

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await call.leave();
  await source.close();
  await bot.shutdown();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

const samplesPerChannel = SAMPLE_RATE / 100; // 10 ms
let phase = 0;
while (!stopping) {
  const data = new Int16Array(samplesPerChannel * CHANNELS);
  for (let i = 0; i < samplesPerChannel; i++) {
    const sample = Math.round(Math.sin(phase) * 0.2 * 32767);
    phase += (2 * Math.PI * 440) / SAMPLE_RATE;
    for (let c = 0; c < CHANNELS; c++) data[i * CHANNELS + c] = sample;
  }
  await source.captureFrame(new AudioFrame(data, SAMPLE_RATE, CHANNELS, samplesPerChannel));
}

async function waitForJoinedRoom(id: string) {
  for (let i = 0; i < 60; i++) {
    const r = bot.client.getRoom(id);
    if (r?.getMyMembership() === KnownMembership.Join) return r;
    if (i === 0) log.info({ roomId: id }, "waiting until the bot has joined the room (invite it from an allowlisted account)");
    await new Promise((res) => setTimeout(res, 2000));
  }
  throw new Error(`bot is not in room ${id}`);
}
