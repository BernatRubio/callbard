import { KnownMembership, RoomMemberEvent, type MatrixClient, type MatrixEvent, type RoomMember } from "matrix-js-sdk";
import type { Logger } from "../shared/logger.js";

/**
 * Joins rooms the bot is invited to by an allowlisted user and rejects every other invite.
 * Also handles invites that arrived while the bot was offline.
 */
export function handleInvites(client: MatrixClient, allowlist: readonly string[], log: Logger): void {
  const myUserId = client.getSafeUserId();

  const handle = async (roomId: string, inviter: string | undefined) => {
    try {
      if (inviter && allowlist.includes(inviter)) {
        await client.joinRoom(roomId);
        log.info({ roomId, inviter }, "joined room");
      } else {
        await client.leave(roomId);
        log.info({ roomId, inviter }, "rejected invite from a user not on the allowlist");
      }
    } catch (err) {
      log.warn({ err, roomId, inviter }, "failed to handle invite");
    }
  };

  for (const room of client.getRooms()) {
    if (room.getMyMembership() === KnownMembership.Invite) {
      void handle(room.roomId, room.getMember(myUserId)?.events.member?.getSender());
    }
  }

  client.on(RoomMemberEvent.Membership, (event: MatrixEvent, member: RoomMember) => {
    if (member.userId !== myUserId || member.membership !== KnownMembership.Invite) return;
    void handle(member.roomId, event.getSender());
  });
}
