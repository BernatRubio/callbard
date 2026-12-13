import { EventType, KnownMembership, type MatrixClient } from "matrix-js-sdk";
import type { Logger } from "../shared/logger.js";

/**
 * matrix.org has no delayed events, so if the bot crashed in a call, its old device's membership
 * stays until it expires and clients keep showing a ghost bot. Blank those memberships at startup.
 */
export async function clearStaleCallMemberships(client: MatrixClient, log: Logger): Promise<void> {
  const userId = client.getSafeUserId();
  const deviceId = client.getDeviceId();
  for (const room of client.getRooms()) {
    if (room.getMyMembership() !== KnownMembership.Join) continue;
    const events = room.currentState.getStateEvents(EventType.GroupCallMemberPrefix);
    for (const event of events) {
      const content = event.getContent<{ device_id?: string }>();
      if (event.getSender() !== userId || !content.device_id || content.device_id === deviceId) continue;
      try {
        await client.sendStateEvent(room.roomId, EventType.GroupCallMemberPrefix, {}, event.getStateKey()!);
        log.info({ roomId: room.roomId, deviceId: content.device_id }, "cleared stale call membership");
      } catch (err) {
        log.warn({ err, roomId: room.roomId }, "could not clear stale call membership");
      }
    }
  }
}
