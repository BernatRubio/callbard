# Keep one device across restarts

Supersedes ADR-0003.

matrix-js-sdk's Rust crypto has no persistent store in Node, so the bot used to log in as a new device on every start (ADR-0003). That assumed senders' clients notice a new device within a few seconds. In practice an Element client took between 26 seconds and 5 minutes. Until it noticed, it encrypted with room keys it shared with no device of the bot, so commands sent after a restart were lost: no key ever arrives, and the key backup can't hold a key no device of the bot received.

So the bot keeps its device. Its crypto store lives in memory in `fake-indexeddb`, and the bot saves a snapshot of it to `data/crypto-store` after every sync and on shutdown. On the next start it loads the snapshot and reuses the device's access token from `data/state.json`. Senders never have to discover a new device, and keys sent while the bot was stopped wait for it on the homeserver. A prototype restarted four times and read every command, including ones sent seconds after it started.

## Consequences

- Shutdown no longer logs the device out. `pnpm forget-device` logs it out and deletes the saved state, and the next start creates a new device.
- The bot falls back to a new device, logging the old one out, only when the saved state is missing, or when the homeserver says the access token is no longer valid. A network error at startup is an error, not a reason to make a new device.
- A crash loses whatever reached the store since the last snapshot. Lost room keys can come back from the key backup. A lost update to a to-device (Olm) session makes the SDK set up a new one, which it does by itself.
- The bot still ignores messages sent before it started, even though it can now read them: a command from while it was stopped shouldn't suddenly run.
- A kept device can still have a call membership from a run that crashed. At startup the bot blanks all its own call memberships, its current device's included.
- The homeserver must still allow `m.login.password` for the first login, and the recovery key is still needed to cross-sign a new device and load the key backup's key.

## Considered Options

- **A new device on every start** (ADR-0003): no state to keep, but commands are lost after every restart while senders catch up.
- **matrix-bot-sdk's SQLite crypto store**: it can't send the encrypted to-device messages that media keys need, and the two SDKs can't share one device.
