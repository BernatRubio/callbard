import {
  AudioSource,
  EncryptionType,
  LocalAudioTrack,
  Room,
  TrackPublishOptions,
  TrackSource,
  type KeyProvider,
  type KeyProviderOptions,
} from "@livekit/rtc-node";
import type { Logger } from "../logger.js";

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
  fetchImpl: typeof fetch = fetch,
): Promise<SfuGrant> {
  const res = await fetchImpl(`${serviceUrl.replace(/\/+$/, "")}/sfu/get`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ room: matrixRoomId, openid_token: openIdToken, device_id: deviceId }),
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

type KeySetter = Pick<KeyProvider, "setKey">;

/** Buffers media keys until the LiveKit room exists, then applies them as they arrive. */
export class MediaKeyRing {
  private readonly pending: { identity: string; index: number; key: Uint8Array }[] = [];
  private provider: KeySetter | undefined;

  constructor(private readonly log: Logger) {}

  attach(provider: KeySetter): void {
    this.provider = provider;
    for (const { identity, index, key } of this.pending.splice(0)) this.apply(provider, identity, index, key);
  }

  detach(): void {
    this.provider = undefined;
  }

  setKey(identity: string, index: number, key: Uint8Array): void {
    if (this.provider) this.apply(this.provider, identity, index, key);
    else this.pending.push({ identity, index, key });
  }

  private apply(provider: KeySetter, identity: string, index: number, key: Uint8Array): void {
    // setKey takes the key bytes thanks to patches/@livekit__rtc-node@1.2.3.patch (livekit/node-sdks#741).
    provider.setKey(identity, index, key);
    this.log.debug({ identity, index }, "media key set");
  }
}

/** One encrypted LiveKit connection that publishes a single audio track. */
export class LivekitPublisher {
  readonly room = new Room();
  readonly keys: MediaKeyRing;
  private track: LocalAudioTrack | undefined;

  constructor(private readonly log: Logger) {
    this.keys = new MediaKeyRing(log);
  }

  async connect(grant: SfuGrant): Promise<void> {
    await this.room.connect(grant.url, grant.jwt, {
      autoSubscribe: false,
      dynacast: false,
      encryption: { encryptionType: EncryptionType.GCM, keyProviderOptions: ELEMENT_CALL_KEY_PROVIDER_OPTIONS },
    });
    // E2EEManager.keyProvider is private in the typings but is the only way to set per-participant keys.
    const provider = (this.room.e2eeManager as unknown as { keyProvider?: KeyProvider } | undefined)?.keyProvider;
    if (!provider) throw new Error("LiveKit room connected without end-to-end encryption");
    this.keys.attach(provider);
    this.log.info({ room: this.room.name, identity: this.room.localParticipant?.identity }, "connected to LiveKit");
  }

  async publish(source: AudioSource): Promise<void> {
    const participant = this.room.localParticipant;
    if (!participant) throw new Error("not connected");
    this.track = LocalAudioTrack.createAudioTrack("music", source);
    await participant.publishTrack(
      this.track,
      new TrackPublishOptions({
        source: TrackSource.SOURCE_MICROPHONE,
        dtx: false, // DTX is for speech pauses; it hurts music
        red: true,
        audioEncoding: { maxBitrate: 128_000n },
      }),
    );
    this.log.info("audio track published");
  }

  async disconnect(): Promise<void> {
    this.keys.detach();
    try {
      await this.room.disconnect();
    } finally {
      await this.track?.close(false); // the caller owns the AudioSource
      this.track = undefined;
    }
  }
}
