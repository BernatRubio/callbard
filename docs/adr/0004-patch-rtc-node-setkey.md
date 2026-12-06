# Patch @livekit/rtc-node so setKey sends the key bytes

Element Call gives each participant its own media key. In `@livekit/rtc-node` 1.2.3, `KeyProvider.setKey(identity, index)` never sends the key bytes to the native layer, so per-participant keys can't be set ([livekit/node-sdks#741](https://github.com/livekit/node-sdks/issues/741); the fix, PR #768, was unmerged as of 2026-12-05).

We fix it with `pnpm patch` (`patches/@livekit__rtc-node@1.2.3.patch`, giving `setKey(identity, index, key)`) and pin the exact version, because the patch only applies to 1.2.3. We reach the provider through the private `room.e2eeManager.keyProvider`.

**When upgrading rtc-node:** check whether upstream `setKey` takes the key. If it does, drop the patch and adapt `LivekitPublisher.setKey`. Then re-run `pnpm spike` against a real Element call, because the unit tests can't prove that Element can decrypt the audio.
