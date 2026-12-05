import { EventEmitter } from "node:events";
import type { MatrixClient, Room } from "matrix-js-sdk";
import {
  MatrixRTCSessionEvent,
  type CallMembership,
  type MatrixRTCSession,
} from "matrix-js-sdk/lib/matrixrtc/index.js";
import type { AudioSource } from "@livekit/rtc-node";
import type { Logger } from "../logger.js";
import { fetchSfuGrant, LivekitPublisher } from "./livekit.js";
import { discoverLivekitServiceUrl } from "./transport.js";

/** Our membership expires after this long unless refreshed (matrix.org has no delayed events). */
const MEMBERSHIP_EXPIRY_MS = 15 * 60_000;

export interface CallEvents {
  /** The number of call members other than the bot changed. */
  members: [others: number];
  /** The membership manager gave up (e.g. repeated send failures). */
  error: [unknown];
}

/**
 * The bot's presence in one room's call: MatrixRTC membership (state event + media keys over
 * to-device) and the encrypted LiveKit connection publishing the music.
 */
export class CallSession extends EventEmitter<CallEvents> {
  private readonly session: MatrixRTCSession;
  private readonly publisher: LivekitPublisher;
  private joined = false;

  constructor(
    private readonly client: MatrixClient,
    readonly room: Room,
    private readonly log: Logger,
  ) {
    super();
    this.session = client.matrixRTC.getRoomSession(room);
    this.publisher = new LivekitPublisher(log);
  }

  get isJoined(): boolean {
    return this.joined;
  }

  /** Number of call members other than this bot device. */
  otherMemberCount(): number {
    return this.session.memberships.filter((m) => !this.isMe(m)).length;
  }

  async join(source: AudioSource): Promise<void> {
    if (this.joined) return;
    const userId = this.client.getSafeUserId();
    const deviceId = this.client.getDeviceId();
    if (!deviceId) throw new Error("client has no device ID");

    const serviceUrl = await discoverLivekitServiceUrl(this.client, this.log);
    this.log.info({ roomId: this.room.roomId, serviceUrl }, "joining call");

    this.session.on(MatrixRTCSessionEvent.EncryptionKeyChanged, this.onKey);
    this.session.on(MatrixRTCSessionEvent.MembershipsChanged, this.onMemberships);
    this.session.on(MatrixRTCSessionEvent.MembershipManagerError, this.onManagerError);

    // Compatibility mode (org.matrix.msc3401.call.member state event), which Element Call uses by default.
    // For legacy memberships the member ID must be "@user:server:DEVICE"; that is also our LiveKit identity.
    this.session.join(
      { userId, deviceId, memberId: `${userId}:${deviceId}` },
      [{ type: "livekit", livekit_service_url: serviceUrl }],
      { manageMediaKeys: true, membershipEventExpiryMs: MEMBERSHIP_EXPIRY_MS },
    );
    this.joined = true;

    try {
      const openId = await this.client.getOpenIdToken();
      const grant = await fetchSfuGrant(serviceUrl, this.room.roomId, deviceId, openId);
      await this.publisher.connect(grant);
      await this.publisher.publish(source);
    } catch (err) {
      await this.leave();
      throw err;
    }
  }

  async leave(): Promise<void> {
    if (!this.joined) return;
    this.joined = false;
    this.session.off(MatrixRTCSessionEvent.EncryptionKeyChanged, this.onKey);
    this.session.off(MatrixRTCSessionEvent.MembershipsChanged, this.onMemberships);
    this.session.off(MatrixRTCSessionEvent.MembershipManagerError, this.onManagerError);
    const results = await Promise.allSettled([this.session.leave(10_000), this.publisher.disconnect()]);
    for (const r of results) if (r.status === "rejected") this.log.warn({ err: r.reason }, "error while leaving call");
    this.log.info({ roomId: this.room.roomId }, "left call");
  }

  private isMe(m: CallMembership): boolean {
    return m.userId === this.client.getUserId() && m.deviceId === this.client.getDeviceId();
  }

  private readonly onKey = (key: Uint8Array, index: number, _member: unknown, backendIdentity: string) => {
    this.publisher.keys.setKey(backendIdentity, index, key);
  };

  private readonly onMemberships = () => {
    const others = this.otherMemberCount();
    this.log.debug({ roomId: this.room.roomId, others }, "call memberships changed");
    if (this.joined) this.emit("members", others);
  };

  private readonly onManagerError = (err: unknown) => {
    this.log.error({ err }, "call membership manager failed");
    this.emit("error", err);
  };
}
