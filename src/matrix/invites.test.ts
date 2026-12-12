import { EventEmitter } from "node:events";
import { RoomMemberEvent, type MatrixClient } from "matrix-js-sdk";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { handleInvites } from "./invites.js";

const BOT = "@bot:hs";
const ALLOWED = "@alice:hs";

/** A client already invited to one room per given inviter, recording which invites it accepts and rejects. */
function setup(...waitingFrom: string[]) {
  const did: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    getSafeUserId: () => BOT,
    getRooms: () =>
      waitingFrom.map((inviter) => ({
        roomId: `!from-${inviter}`,
        getMyMembership: () => "invite",
        getMember: () => ({ events: { member: { getSender: () => inviter } } }),
      })),
    joinRoom: async (roomId: string) => void did.push(`join ${roomId}`),
    leave: async (roomId: string) => void did.push(`reject ${roomId}`),
  });
  handleInvites(client as unknown as MatrixClient, [ALLOWED], pino({ level: "silent" }));
  const membership = (userId: string, value: string, sender: string) =>
    client.emit(RoomMemberEvent.Membership, { getSender: () => sender }, { userId, membership: value, roomId: "!new" });
  return { did, membership };
}

describe("handleInvites", () => {
  it("accepts an allowed inviter's invite and rejects anyone else's", () => {
    const { did, membership } = setup();
    membership(BOT, "invite", ALLOWED);
    membership(BOT, "invite", "@alice:evil");
    expect(did).toEqual(["join !new", "reject !new"]);
  });

  it("does the same for invites that arrived while the bot was offline", () => {
    const { did } = setup(ALLOWED, "@mallory:hs");
    expect(did).toEqual([`join !from-${ALLOWED}`, "reject !from-@mallory:hs"]);
  });

  it("ignores other members' invites and the bot's other membership changes", () => {
    const { did, membership } = setup();
    membership("@bob:hs", "invite", ALLOWED);
    membership(BOT, "join", BOT);
    expect(did).toEqual([]);
  });
});
