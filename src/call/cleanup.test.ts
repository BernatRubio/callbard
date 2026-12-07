import { EventType, KnownMembership, type MatrixClient } from "matrix-js-sdk";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { clearStaleCallMemberships } from "./cleanup.js";

/** A call membership state event, as clearStaleCallMemberships reads it. */
const membership = (sender: string, deviceId: string | undefined) => ({
  getSender: () => sender,
  getContent: () => (deviceId ? { device_id: deviceId } : {}),
  getStateKey: () => `_${sender}_${deviceId ?? "gone"}_m.call`,
});

function fakeClient(events: ReturnType<typeof membership>[]) {
  const blanked: string[] = [];
  const room = {
    roomId: "!room:hs",
    getMyMembership: () => KnownMembership.Join,
    currentState: { getStateEvents: (type: string) => (type === EventType.GroupCallMemberPrefix ? events : []) },
  };
  const client = {
    getSafeUserId: () => "@bot:hs",
    getDeviceId: () => "NOW",
    getRooms: () => [room],
    sendStateEvent: async (_roomId: string, _type: string, content: object, stateKey: string) => {
      expect(content).toEqual({});
      blanked.push(stateKey);
      return { event_id: "$e" };
    },
  };
  return { client: client as unknown as MatrixClient, blanked };
}

describe("clearStaleCallMemberships", () => {
  it("blanks every call membership of the bot's, its current device's too", async () => {
    // At startup the bot is in no call, and with a kept device (ADR-0005) a crashed run's membership is its own.
    const { client, blanked } = fakeClient([
      membership("@bot:hs", "NOW"),
      membership("@bot:hs", "OLD"),
      membership("@bot:hs", undefined), // already blank
      membership("@someone:hs", "THEIRS"),
    ]);
    await clearStaleCallMemberships(client, pino({ level: "silent" }));
    expect(blanked).toEqual(["_@bot:hs_NOW_m.call", "_@bot:hs_OLD_m.call"]);
  });
});
