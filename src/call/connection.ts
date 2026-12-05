import { AudioFrame, AudioSource } from "@livekit/rtc-node";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { CHANNELS, SAMPLE_RATE, SAMPLES_PER_CHANNEL } from "../audio/pipeline.js";
import type { Logger } from "../logger.js";
import type { AudioSink, CallConnection } from "../player/player.js";
import { CallSession } from "./rtcSession.js";

/** Small buffer so skip/pause react quickly; captureFrame blocks while it is full, which paces playback. */
const SOURCE_QUEUE_MS = 400;

/** Wires a CallSession to a LiveKit AudioSource for the player. */
export function openCallConnection(client: MatrixClient, room: Room, log: Logger): CallConnection {
  const source = new AudioSource(SAMPLE_RATE, CHANNELS, SOURCE_QUEUE_MS);
  const session = new CallSession(client, room, log);
  const sink: AudioSink = {
    captureFrame: (frame) => source.captureFrame(new AudioFrame(frame, SAMPLE_RATE, CHANNELS, SAMPLES_PER_CHANNEL)),
    clearQueue: () => source.clearQueue(),
    close: () => source.close(),
  };
  return {
    sink,
    join: () => session.join(source),
    leave: () => session.leave(),
    otherMemberCount: () => session.otherMemberCount(),
    on: session.on.bind(session),
  };
}
