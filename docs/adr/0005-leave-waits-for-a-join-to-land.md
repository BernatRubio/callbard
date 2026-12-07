# Leaving waits for a join under way to land

When the bot leaves a call while it is still joining it, as with a `!stop` sent during a `!play`'s join, the join runs to the end and the bot then leaves the call. `RoomCall.leave()` marks the join as cancelled and resolves once that call has left, so a `!stop`'s reply waits for the join too.

We keep it that way because cutting a join short gains little. Most of a join is the LiveKit connection, and in `@livekit/rtc-node` 1.2.3 (pinned, ADR-0004) `Room.connect()` can't be cancelled and `disconnect()` does nothing until it has connected. A cancelled join would still have to wait for the step it is in. All it could skip is the last steps, so a `!stop` sent early would spare call members the bot's call membership appearing and disappearing. That isn't worth a second way to interrupt a join in `CallSession`, next to the one for a call membership that breaks while joining, which is where call bugs have come from.

Revisit this if rtc-node can cancel a connection: then a `!stop` during a join could reply at once.

## Considered Options

- **`CallSession.leave()` cuts its own join short**, through the same race a broken call membership uses. `RoomCall` would no longer track a cancelled join once its call is open, but `leave()` and the join's own leave on failure must then never both leave.
- **`join(signal)` takes an `AbortSignal`** from `RoomCall`: the same gain, with a wider interface.
