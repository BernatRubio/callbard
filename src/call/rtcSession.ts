import { EventEmitter } from "node:events";
import type { IOpenIDToken, MatrixClient, Room, TypedEventEmitter } from "matrix-js-sdk";
import {
  MatrixRTCSessionEvent,
  type MatrixRTCSession,
  type MatrixRTCSessionEventHandlerMap,
} from "matrix-js-sdk/lib/matrixrtc/index.js";
import type { Logger } from "../shared/logger.js";
import { LivekitPublisher } from "./livekit.js";
import type { SingleUseCall } from "./roomCall.js";
import { discoverLivekitServiceUrl } from "./transport.js";

/** Our membership expires after this long unless refreshed: the bot doesn't use delayed events (ADR-0002). */
const MEMBERSHIP_EXPIRY_MS = 15 * 60_000;

/** Where a publisher connects: the homeserver's LiveKit token service, and who asks it for a LiveKit token. */
export interface PublishTarget {
  serviceUrl: string;
  roomId: string;
  deviceId: string;
  openIdToken: IOpenIDToken;
}

/** One encrypted LiveKit connection that publishes the bot's audio, as `LivekitPublisher` provides it. */
export interface Publisher {
  /**
   * Gets a LiveKit token from the token service and connects with end-to-end encryption. Calls `onLost` if
   * the connection later drops for good, but not once close() has been called.
   */
  connect(target: PublishTarget, onLost: (err: unknown) => void): Promise<void>;
  /** Sets a call member's media key. Only valid once connected. */
  setKey(identity: string, index: number, key: Uint8Array): void;
  publish(): Promise<void>;
  /** Resolves once the frame is buffered. Blocks while the buffer is full. */
  sendFrame(frame: Int16Array): Promise<void>;
  dropBufferedAudio(): void;
  /** Disconnects and releases the audio. */
  close(): Promise<void>;
}

export interface CallSessionDeps {
  client: Pick<MatrixClient, "getSafeUserId" | "getDeviceId" | "getOpenIdToken" | "getRTCTransports" | "getDomain">;
  room: Pick<Room, "roomId" | "loadMembersIfNeeded">;
  /** The room's MatrixRTC session. matrix-js-sdk keeps one per room, shared by every CallSession. */
  session: Pick<MatrixRTCSession, "memberships" | "ensureRecalculateSessionMembers" | "join" | "leave" | "reemitEncryptionKeys"> &
    Pick<TypedEventEmitter<MatrixRTCSessionEvent, MatrixRTCSessionEventHandlerMap>, "on" | "off">;
  publisher: Publisher;
  log: Logger;
}

/** Opens a CallSession on the room's MatrixRTC session, publishing through LiveKit. */
export function openCallSession(client: MatrixClient, room: Room, sendTwice: boolean, log: Logger): CallSession {
  return new CallSession({
    client,
    room,
    session: client.matrixRTC.getRoomSession(room),
    publisher: new LivekitPublisher(sendTwice, log),
    log,
  });
}

/**
 * One stay in a room's call: MatrixRTC membership (state event + media keys over to-device) and the
 * encrypted LiveKit connection publishing the music. Joined at most once, then left; `RoomCall` opens a
 * new one for each join.
 */
export class CallSession extends EventEmitter<{ members: []; error: [unknown] }> implements SingleUseCall {
  /** While joining: fails the join, because the membership or the LiveKit connection broke. */
  private breakJoin: ((err: unknown) => void) | undefined;

  constructor(private readonly deps: CallSessionDeps) {
    super();
  }

  otherMemberCount(): number {
    const { client, session } = this.deps;
    const userId = client.getSafeUserId();
    const deviceId = client.getDeviceId();
    return session.memberships.filter((m) => m.userId !== userId || m.deviceId !== deviceId).length;
  }

  async join(): Promise<void> {
    const { client, room, session, publisher, log } = this.deps;
    const broken = Promise.withResolvers<never>();
    broken.promise.catch(() => {});
    this.breakJoin = broken.reject;
    let step: Promise<unknown> = Promise.resolve();
    /** Waits for a step of the join, unless the call breaks first. */
    const unlessBroken = <T>(promise: Promise<T>): Promise<T> => {
      step = promise;
      return Promise.race([promise, broken.promise]);
    };
    try {
      const userId = client.getSafeUserId();
      const deviceId = client.getDeviceId()!;
      const serviceUrl = await discoverLivekitServiceUrl(client, log);
      log.info({ serviceUrl }, "joining call");

      // The client syncs with lazy-loaded members, and the session ignores call memberships of users it
      // doesn't know are in the room: it would neither count them nor send them our media key.
      await room.loadMembersIfNeeded();
      await session.ensureRecalculateSessionMembers();

      session.on(MatrixRTCSessionEvent.MembershipsChanged, this.onMemberships);
      session.on(MatrixRTCSessionEvent.MembershipManagerError, this.onBroken);
      // Compatibility mode (org.matrix.msc3401.call.member state event), which Element Call uses by default.
      // For legacy memberships the member ID must be "@user:server:DEVICE"; that is also our LiveKit identity.
      session.join(
        { userId, deviceId, memberId: `${userId}:${deviceId}` },
        [{ type: "livekit", livekit_service_url: serviceUrl }],
        { manageMediaKeys: true, membershipEventExpiryMs: MEMBERSHIP_EXPIRY_MS },
      );

      const openIdToken = await unlessBroken(client.getOpenIdToken());
      await unlessBroken(
        publisher.connect({ serviceUrl, roomId: room.roomId, deviceId, openIdToken }, this.onBroken),
      );
      // The session keeps the media keys that arrived while we connected: replay them, then follow new ones.
      session.on(MatrixRTCSessionEvent.EncryptionKeyChanged, this.onKey);
      session.reemitEncryptionKeys();
      await unlessBroken(publisher.publish());
    } catch (err) {
      // A step cut short by a broken call may still be connecting: let it finish, so leaving releases it.
      await step.catch(() => {});
      await this.leave();
      throw err;
    } finally {
      this.breakJoin = undefined;
    }
  }

  async leave(): Promise<void> {
    const { session, publisher, log } = this.deps;
    session.off(MatrixRTCSessionEvent.EncryptionKeyChanged, this.onKey);
    session.off(MatrixRTCSessionEvent.MembershipsChanged, this.onMemberships);
    session.off(MatrixRTCSessionEvent.MembershipManagerError, this.onBroken);
    const results = await Promise.allSettled([session.leave(10_000), publisher.close()]);
    for (const r of results) if (r.status === "rejected") log.warn({ err: r.reason }, "error while leaving call");
    log.info("left call");
  }

  sendFrame(frame: Int16Array): Promise<void> {
    return this.deps.publisher.sendFrame(frame);
  }

  dropBufferedAudio(): void {
    this.deps.publisher.dropBufferedAudio();
  }

  private readonly onKey = (key: Uint8Array, index: number, _member: unknown, backendIdentity: string) => {
    this.deps.publisher.setKey(backendIdentity, index, key);
  };

  private readonly onMemberships = () => {
    this.deps.log.debug({ others: this.otherMemberCount() }, "call memberships changed");
    this.emit("members");
  };

  /** The membership manager failed, or the LiveKit connection dropped for good. */
  private readonly onBroken = (err: unknown) => {
    if (this.breakJoin) this.breakJoin(err);
    else this.emit("error", err);
  };
}
