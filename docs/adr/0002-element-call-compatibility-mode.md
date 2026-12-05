# Join calls in Element Call's compatibility mode

The bot joins calls the way Element Call's default "compatibility" mode does:
- it announces itself with an `org.matrix.msc3401.call.member` state event;
- it publishes a legacy `livekit` transport with a `livekit_service_url`;
- it gets its LiveKit token from the homeserver's lk-jwt-service at `POST /sfu/get`, which gives it the LiveKit identity `@user:server:DEVICE`;
- it exchanges media keys as encrypted to-device messages (`io.element.call.encryption_keys`).

We chose this because it is what current Element clients use, and because many homeservers don't support the newer mode's building blocks yet. matrix.org, for one, had sticky events (MSC4354) and delayed events (MSC4140) off as of 2026-12. The bot finds the LiveKit service through the homeserver: first `GET /_matrix/client/v1/rtc/transports`, then the `org.matrix.msc4143.rtc_foci` key in `.well-known/matrix/client`. A homeserver that advertises neither can't host calls for the bot.

The LiveKit encryption settings must match Element Call's key provider exactly: GCM, HKDF, salt `LKFrameEncryptionKey`, ratchet window 10, key ring 256. Otherwise listeners can't decrypt the audio.

## Consequences

- The bot doesn't use delayed events, so a crashed bot's call membership lingers until it expires. The bot uses a 15-minute expiry and blanks its old devices' memberships at startup.
- When Element Call makes "Matrix 2.0" mode the default (`m.rtc.member` sticky events, `/rtc/livekit/get_token`, hashed identities), this has to be revisited. matrix-js-sdk supports it via `unstableSendStickyEvents`.
