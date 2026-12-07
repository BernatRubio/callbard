import { EventEmitter } from "node:events";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { MatrixRTCSessionEvent, type MatrixRTCSession } from "matrix-js-sdk/lib/matrixrtc/index.js";
import type { Logger } from "../logger.js";
import { fetchSfuGrant, LivekitPublisher } from "./livekit.js";
import type { SingleUseCall } from "./roomCall.js";
import { discoverLivekitServiceUrl } from "./transport.js";

/** Our membership expires after this long unless refreshed: the bot doesn't use delayed events (ADR-0002). */
const MEMBERSHIP_EXPIRY_MS = 15 * 60_000;

/**
 * One stay in a room's call: MatrixRTC membership (state event + media keys over to-device) and the
 * encrypted LiveKit connection publishing the music. Joined at most once, then left; `RoomCall` opens a
 * new one for each join.
 */
export class CallSession extends EventEmitter<{ members: []; error: [unknown] }> implements SingleUseCall {
  private readonly session: MatrixRTCSession;
  private readonly publisher: LivekitPublisher;

  constructor(
    private readonly client: MatrixClient,
    private readonly room: Room,
    private readonly log: Logger,
  ) {
    super();
    this.session = client.matrixRTC.getRoomSession(room);
    this.publisher = new LivekitPublisher(log);
  }

  otherMemberCount(): number {
    const userId = this.client.getUserId();
    const deviceId = this.client.getDeviceId();
    return this.session.memberships.filter((m) => m.userId !== userId || m.deviceId !== deviceId).length;
  }

  async join(): Promise<void> {
    try {
      const userId = this.client.getSafeUserId();
      const deviceId = this.client.getDeviceId()!;
      const serviceUrl = await discoverLivekitServiceUrl(this.client, this.log);
      this.log.info({ serviceUrl }, "joining call");

      // The client syncs with lazy-loaded members, and the session ignores call memberships of users it
      // doesn't know are in the room: it would neither count them nor send them our media key.
      await this.room.loadMembersIfNeeded();
      await this.session.ensureRecalculateSessionMembers();

      this.session.on(MatrixRTCSessionEvent.MembershipsChanged, this.onMemberships);
      this.session.on(MatrixRTCSessionEvent.MembershipManagerError, this.onManagerError);
      // Compatibility mode (org.matrix.msc3401.call.member state event), which Element Call uses by default.
      // For legacy memberships the member ID must be "@user:server:DEVICE"; that is also our LiveKit identity.
      this.session.join(
        { userId, deviceId, memberId: `${userId}:${deviceId}` },
        [{ type: "livekit", livekit_service_url: serviceUrl }],
        { manageMediaKeys: true, membershipEventExpiryMs: MEMBERSHIP_EXPIRY_MS },
      );

      const grant = await fetchSfuGrant(serviceUrl, this.room.roomId, deviceId, await this.client.getOpenIdToken());
      await this.publisher.connect(grant);
      // The session keeps the media keys that arrived while we connected: replay them, then follow new ones.
      this.session.on(MatrixRTCSessionEvent.EncryptionKeyChanged, this.onKey);
      this.session.reemitEncryptionKeys();
      await this.publisher.publish();
    } catch (err) {
      await this.leave();
      throw err;
    }
  }

  async leave(): Promise<void> {
    this.session.off(MatrixRTCSessionEvent.EncryptionKeyChanged, this.onKey);
    this.session.off(MatrixRTCSessionEvent.MembershipsChanged, this.onMemberships);
    this.session.off(MatrixRTCSessionEvent.MembershipManagerError, this.onManagerError);
    const results = await Promise.allSettled([this.session.leave(10_000), this.publisher.close()]);
    for (const r of results) if (r.status === "rejected") this.log.warn({ err: r.reason }, "error while leaving call");
    this.log.info("left call");
  }

  sendFrame(frame: Int16Array): Promise<void> {
    return this.publisher.sendFrame(frame);
  }

  dropBufferedAudio(): void {
    this.publisher.dropBufferedAudio();
  }

  private readonly onKey = (key: Uint8Array, index: number, _member: unknown, backendIdentity: string) => {
    this.publisher.setKey(backendIdentity, index, key);
  };

  private readonly onMemberships = () => {
    this.log.debug({ others: this.otherMemberCount() }, "call memberships changed");
    this.emit("members");
  };

  private readonly onManagerError = (err: unknown) => this.emit("error", err);
}
