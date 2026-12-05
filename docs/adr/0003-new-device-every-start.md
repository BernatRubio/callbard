# A new device on every start, verified from secret storage

matrix-js-sdk's Rust crypto has no persistent store in Node; IndexedDB doesn't exist there. So the bot logs in with its password as a new device on every start, as the SDK README recommends. The homeserver must therefore allow `m.login.password`; MAS-based servers like matrix.org do, through their compatibility layer. Three things keep that workable:

1. **No device pile-up.** The bot saves its access token in `data/state.json` and logs that device out on the next start. We use `POST /logout` because it works on every homeserver without extra auth. `DELETE /devices` needs user-interactive auth, and homeservers using the Matrix Authentication Service (MAS), such as matrix.org, don't allow it through the client API at all.
2. **The new device is verified.** The bot imports the account's cross-signing keys from secret storage using the recovery key, then signs the new device. Element hides or distrusts devices that aren't cross-signed. Fetch the account's public keys first (`userHasCrossSigningKeys(userId, true)`), or the import fails.
3. **First run sets things up.** If the account has no cross-signing yet, the bot creates it and a recovery key, and saves the key to `data/recovery-key.txt`.

## Consequences

- The bot can't read messages sent before it started, which a command bot doesn't need.
- For a few seconds after a restart, other clients may not yet encrypt to the new device.
- Losing the recovery key means resetting the bot account's encryption in Element.

## Considered Options

- **Persist the crypto store** (fake-indexeddb with snapshots, or matrix-bot-sdk's SQLite store): unverified for matrix-js-sdk. matrix-bot-sdk can't send the encrypted to-device messages that media keys need, and the two SDKs can't share one device.
