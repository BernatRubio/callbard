import {
  AudioFrame,
  AudioSource,
  EncryptionType,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
  type KeyProvider,
  type KeyProviderOptions,
} from "@livekit/rtc-node";
import { CHANNELS, SAMPLE_RATE, SAMPLES_PER_CHANNEL } from "../audio/pipeline.js";
import type { Logger } from "../logger.js";
import { MediaKeys, type MediaKeysPort } from "./mediaKeys.js";
import type { Publisher, PublishTarget } from "./rtcSession.js";

/**
 * Must match Element Call's MatrixKeyProvider so both sides derive the same frame keys
 * (and MSC4195: 256-entry key ring, salt "LKFrameEncryptionKey").
 */
export const ELEMENT_CALL_KEY_PROVIDER_OPTIONS: KeyProviderOptions = {
  ratchetSalt: new TextEncoder().encode("LKFrameEncryptionKey"),
  ratchetWindowSize: 10,
  keyRingSize: 256,
  failureTolerance: -1,
  // KeyDerivationFunction.HKDF. The enum lives in @livekit/rtc-ffi-bindings, which rtc-node doesn't re-export.
  keyDerivationFunction: 1,
};

/** Small buffer so skip/pause react quickly; sendFrame blocks while it is full, which paces playback. */
const SOURCE_QUEUE_MS = 400;

export interface SfuGrant {
  url: string;
  jwt: string;
}

/**
 * Exchanges a Matrix OpenID token for a LiveKit token at the homeserver's lk-jwt-service.
 * This is the legacy (`livekit_service_url`) flow Element Call uses in compatibility mode; the
 * resulting LiveKit identity is `@user:server:DEVICEID`.
 */
export async function fetchSfuGrant(
  serviceUrl: string,
  matrixRoomId: string,
  deviceId: string,
  openIdToken: object,
): Promise<SfuGrant> {
  const res = await fetch(`${serviceUrl.replace(/\/+$/, "")}/sfu/get`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ room: matrixRoomId, openid_token: openIdToken, device_id: deviceId }),
    signal: AbortSignal.timeout(10_000), // a !stop waits for the join (ADR-0005), so the join mustn't hang
  });
  if (!res.ok) {
    throw new Error(`LiveKit token service returned ${res.status}: ${await res.text()}`);
  }
  const body = (await res.json()) as Partial<SfuGrant>;
  if (typeof body.url !== "string" || typeof body.jwt !== "string") {
    throw new Error("LiveKit token service response is missing url or jwt");
  }
  return { url: body.url, jwt: body.jwt };
}

/**
 * Wraps 10 ms of samples in an rtc-node AudioFrame. rtc-node hands native code the frame's whole
 * ArrayBuffer and ignores byteOffset (AudioFrame.protoInfo), so a view into a larger buffer would send
 * the wrong samples: copy one into a buffer of its own.
 */
export function toAudioFrame(samples: Int16Array): AudioFrame {
  const ownsBuffer = samples.byteOffset === 0 && samples.buffer.byteLength === samples.byteLength;
  return new AudioFrame(ownsBuffer ? samples : samples.slice(), SAMPLE_RATE, CHANNELS, SAMPLES_PER_CHANNEL);
}

/** Adapts a connected, end-to-end encrypted rtc-node room to what MediaKeys needs. */
function rtcNodeMediaKeysPort(room: Room): MediaKeysPort {
  // E2EEManager.keyProvider is private in the typings but is the only way to set per-participant keys.
  const e2ee = room.e2eeManager;
  const keyProvider = (e2ee as unknown as { keyProvider?: KeyProvider } | undefined)?.keyProvider;
  const localIdentity = room.localParticipant?.identity;
  if (!e2ee || !keyProvider) throw new Error("LiveKit room connected without end-to-end encryption");
  if (!localIdentity) throw new Error("LiveKit room connected without a local participant");
  return {
    localIdentity,
    // setKey takes the key bytes, and setKeyIndex finds its cryptor by track SID, only thanks to
    // patches/@livekit__rtc-node@1.2.3.patch (ADR-0004).
    setKey: (identity, index, key) => keyProvider.setKey(identity, index, key),
    ourFrameCryptors: () => e2ee.frameCryptors().filter((c) => c.participantIdentity === localIdentity),
  };
}

/** One encrypted LiveKit connection that publishes a single audio track. */
export class LivekitPublisher implements Publisher {
  private readonly room = new Room();
  private readonly source = new AudioSource(SAMPLE_RATE, CHANNELS, SOURCE_QUEUE_MS);
  private keys: MediaKeys | undefined;
  private track: LocalAudioTrack | undefined;
  private closing = false;

  constructor(private readonly log: Logger) {}

  async connect(
    { serviceUrl, roomId, deviceId, openIdToken }: PublishTarget,
    onLost: (err: unknown) => void,
  ): Promise<void> {
    const grant = await fetchSfuGrant(serviceUrl, roomId, deviceId, openIdToken);
    // rtc-node reconnects by itself and only emits this once it has given up. Audio sent after that goes
    // nowhere without an error.
    this.room.on(RoomEvent.Disconnected, (reason) => {
      if (!this.closing) onLost(new Error(`LiveKit disconnected (reason ${reason})`));
    });
    // A full reconnect publishes the track again, with a new frame cryptor back at key index 0 (ADR-0004).
    this.room.on(RoomEvent.Reconnected, () => this.keys?.trackPublished());
    await this.room.connect(grant.url, grant.jwt, {
      autoSubscribe: false,
      dynacast: false,
      encryption: { encryptionType: EncryptionType.GCM, keyProviderOptions: ELEMENT_CALL_KEY_PROVIDER_OPTIONS },
    });
    this.keys = new MediaKeys(rtcNodeMediaKeysPort(this.room), this.log);
    this.log.info({ room: this.room.name, identity: this.room.localParticipant?.identity }, "connected to LiveKit");
  }

  /** Sets a call member's media key; our own newest key encrypts our audio. Only valid once connected. */
  setKey(identity: string, index: number, key: Uint8Array): void {
    this.keys!.setKey(identity, index, key);
  }

  async publish(): Promise<void> {
    this.track = LocalAudioTrack.createAudioTrack("music", this.source);
    await this.room.localParticipant!.publishTrack(
      this.track,
      new TrackPublishOptions({
        source: TrackSource.SOURCE_MICROPHONE,
        dtx: false, // DTX is for speech pauses; it hurts music
        red: true,
        audioEncoding: { maxBitrate: 128_000n },
      }),
    );
    this.keys!.trackPublished();
    this.log.info("audio track published");
  }

  sendFrame(frame: Int16Array): Promise<void> {
    return this.source.captureFrame(toAudioFrame(frame));
  }

  dropBufferedAudio(): void {
    this.source.clearQueue();
  }

  /** Disconnects and releases the track and the audio source. */
  async close(): Promise<void> {
    this.closing = true;
    try {
      await this.room.disconnect();
    } finally {
      await this.track?.close(false);
      await this.source.close();
    }
  }
}
