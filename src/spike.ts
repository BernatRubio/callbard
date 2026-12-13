/**
 * End-to-end check of the call path: joins the call in one encrypted room and plays a 440 Hz tone.
 * Unit tests can't prove that Element can decrypt and play the audio; this can.
 *
 *   pnpm build && pnpm spike '!roomid:example.org'
 */
import { KnownMembership } from "matrix-js-sdk";
import { CHANNELS, SAMPLE_RATE, SAMPLES_PER_CHANNEL } from "./audio/pipeline.js";
import { openCallSession } from "./call/rtcSession.js";
import { loadConfig } from "./shared/config.js";
import { createLogger } from "./shared/logger.js";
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
const call = openCallSession(bot.client, room, cfg.sendTwice, log);
await call.join();
log.info("playing a 440 Hz tone; press Ctrl+C to stop");

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await call.leave();
  await bot.shutdown();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

let phase = 0;
while (!stopping) {
  const frame = new Int16Array(SAMPLES_PER_CHANNEL * CHANNELS);
  for (let i = 0; i < SAMPLES_PER_CHANNEL; i++) {
    const sample = Math.round(Math.sin(phase) * 0.2 * 32767);
    phase += (2 * Math.PI * 440) / SAMPLE_RATE;
    frame.fill(sample, i * CHANNELS, (i + 1) * CHANNELS);
  }
  await call.sendFrame(frame);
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
