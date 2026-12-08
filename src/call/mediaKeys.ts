/** What MediaKeys needs from an end-to-end encrypted LiveKit connection; `livekit.ts` adapts rtc-node to it. */
export interface MediaKeysPort {
  /** Our LiveKit identity, `@user:server:DEVICE`: the identity the session gives our own media keys. */
  readonly localIdentity: string;
  /** Adds a call member's media key to the key ring. It doesn't change which key encrypts our audio. */
  setKey(identity: string, index: number, key: Uint8Array): void;
  /** The frame cryptors encrypting our audio: none until our track is published. */
  ourFrameCryptors(): { setKeyIndex(index: number): void }[];
}

/** The part of the bot's logger MediaKeys writes to. */
export interface MediaKeysLog {
  debug(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/**
 * A LiveKit connection's media keys: sets every call member's key, and encrypts our audio with our newest one.
 *
 * The session rotates our key when members join or leave, and sends listeners only the new one. livekit-client
 * switches to our key when it is set; rtc-node only adds it to the ring and keeps encrypting with index 0, so
 * anyone who joined since would hear nothing. MediaKeys switches our frame cryptors itself (ADR-0004).
 */
export class MediaKeys {
  /** The index of our newest key, which should encrypt our audio. */
  private ownIndex = 0;
  private published = false;

  constructor(
    private readonly connection: MediaKeysPort,
    private readonly log: MediaKeysLog,
  ) {}

  /** Sets a call member's media key. Our own key also becomes the one that encrypts our audio. */
  setKey(identity: string, index: number, key: Uint8Array): void {
    this.connection.setKey(identity, index, key);
    this.log.debug({ identity, index }, "media key set");
    if (identity !== this.connection.localIdentity) return;
    this.ownIndex = index;
    if (this.published) this.useOwnKey();
  }

  /** Our track is published: encrypts it with our newest key, which may have arrived before it existed. */
  trackPublished(): void {
    this.published = true;
    this.useOwnKey();
  }

  /**
   * Never throws: it runs from the session's key events. If it fails, those who received an earlier key still
   * hear us; only later joiners don't.
   */
  private useOwnKey(): void {
    const identity = this.connection.localIdentity;
    const index = this.ownIndex;
    try {
      const cryptors = this.connection.ourFrameCryptors();
      if (cryptors.length === 0) {
        this.log.warn({ identity, index }, "can't switch the audio track to the new media key: no frame cryptor");
        return;
      }
      for (const cryptor of cryptors) cryptor.setKeyIndex(index);
      this.log.debug({ identity, index }, "audio track encrypted with media key");
    } catch (err) {
      this.log.error({ err, identity, index }, "could not switch the audio track to the new media key");
    }
  }
}
