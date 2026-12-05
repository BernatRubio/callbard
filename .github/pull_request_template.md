## What and why

<!-- What does this change, and why? Link the issue: "Closes #123". -->

## Checklist

- [ ] `pnpm test`, `pnpm typecheck` and `pnpm lint` pass
- [ ] New playback behaviour in `src/player/` has tests
- [ ] If this touches `src/call/` or upgrades `matrix-js-sdk` or `@livekit/rtc-node`: I ran `pnpm build && pnpm spike '<room id>'` with a call open in Element and heard the tone
- [ ] Docs updated where needed (`README.md`, `GLOSSARY.md`, a new or updated ADR in `docs/adr/`)
- [ ] No secrets in the diff or in pasted logs (`.env`, `callbard.env`, `data/state.json`, `data/recovery-key.txt`, access tokens)
