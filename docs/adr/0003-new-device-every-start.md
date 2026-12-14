# A new device on every start, verified from secret storage

matrix-js-sdk's Rust crypto has no persistent store in Node; IndexedDB doesn't exist there. So the bot logs in with its password as a new device on every start, as the SDK README recommends. The homeserver must therefore allow `m.login.password`; MAS-based servers like matrix.org do, through their compatibility layer. Four things keep that workable:

1. **No device pile-up.** The bot saves its access token in `data/state.json` and logs that device out on the next start. We use `POST /logout` because it works on every homeserver without extra auth. `DELETE /devices` needs user-interactive auth, and homeservers using the Matrix Authentication Service (MAS), such as matrix.org, don't allow it through the client API at all.
2. **The new device is verified.** The bot imports the account's cross-signing keys from secret storage using the recovery key, then signs the new device. Element hides or distrusts devices that aren't cross-signed. Fetch the account's public keys first (`userHasCrossSigningKeys(userId, true)`), or the import fails.
3. **First run sets things up.** If the account has no cross-signing yet, the bot creates it and a recovery key, and saves the key to `data/recovery-key.txt`. It publishes the cross-signing keys last, so that a first run cut short leaves nothing the next start can't use or replace.
4. **Messages encrypted for the previous device stay readable.** Senders' clients keep using the room keys they shared with the previous device until they notice the restart. The bot loads the key backup's key from secret storage, so the SDK fetches those room keys from the account's key backup, and the bot waits a few seconds for a message's key before ignoring it. If the account has no key backup, the bot creates one.

## Consequences

- The bot ignores messages sent before it started, which a command bot doesn't need.
- A sender's client that has noticed the previous device is gone, but not yet the new one, encrypts with a new room key no device of the bot receives. The bot can't read those messages, so their commands must be sent again. Clients notice within a few seconds.
- Losing the recovery key means resetting the bot account's encryption in Element.

## Considered Options

- **Persist the crypto store** (fake-indexeddb with snapshots, or matrix-bot-sdk's SQLite store): unverified for matrix-js-sdk. matrix-bot-sdk can't send the encrypted to-device messages that media keys need, and the two SDKs can't share one device.
