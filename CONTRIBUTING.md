# Contributing to callbard

Thanks for helping! Bug reports, docs fixes and code are all welcome.

- **Questions and setup help:** [Discussions](https://github.com/BernatRubio/callbard/discussions).
- **Bugs and feature ideas:** [open an issue](https://github.com/BernatRubio/callbard/issues/new/choose). For a bigger change, open an issue before writing code so we can agree on the approach.
- **Security problems:** see [SECURITY.md](SECURITY.md), never a public issue.

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Development setup

You need Node 24+, [pnpm](https://pnpm.io), ffmpeg and [yt-dlp](https://github.com/yt-dlp/yt-dlp). Use pnpm for everything (`pnpm add`, `pnpm exec`, `pnpm dlx`), not npm or npx.

```sh
pnpm install
pnpm test          # vitest
pnpm typecheck
pnpm lint
pnpm dev           # run the bot from source, with .env (see README)
```

To run the bot you need a Matrix account for it; follow the README's **Setup**. Use a test account, not your own.

## Before you change code

- **Words:** use the terms in [GLOSSARY.md](GLOSSARY.md) (call, call membership, media key, track, queue, player…) in code, comments and docs.
- **Decisions:** read [docs/adr/](docs/adr/) before changing how the bot joins calls, handles encryption or logs in, and before upgrading `matrix-js-sdk` or `@livekit/rtc-node`. If you change one of those decisions, add a new ADR.
- **Layout:**
  - `src/player/`: commands and playback (parsing, replies, queue, pause, volume, idle timeout, prefetch). It's pure: the call, track lookup and decoder are injected, so tests use fakes and drive the player through commands. Put new commands and playback behaviour here, test-first.
  - `src/call/`: MatrixRTC membership, media keys and the encrypted LiveKit publisher.
  - `src/matrix/`: login, encryption and invites. `src/bot.ts` turns room messages into commands for each room's player and sends its replies and announcements.
  - `src/index.ts`: starts the bot and builds each room's player with its call, track lookup and decoder.
  - `src/audio/`: `yt-dlp | ffmpeg` to 48 kHz stereo PCM in 10 ms frames.
- **Keep it general:** callbard should work on any homeserver with an Element Call backend. Don't tie defaults or docs to one setup.

## Testing the call path

Unit tests can't prove that Element can decrypt and play the audio. If you touch `src/call/`, or upgrade `matrix-js-sdk` or `@livekit/rtc-node`:

1. Open a call in Element in a room the bot account has joined.
2. Stop the bot if it's running, or it and the test log each other out. Then run `pnpm build && pnpm spike '<room id>'`.
3. Confirm you hear a 440 Hz tone, and say so in the pull request.

## Pull requests

- Branch from `main` and keep each PR to one change.
- `pnpm test`, `pnpm typecheck` and `pnpm lint` must pass; CI checks them too.
- Write commit messages as [Conventional Commits](https://www.conventionalcommits.org/): `feat(player): add !shuffle`, `fix(call): …`, `docs: …`.
- Update the README when you add or change a command or a setting.
- Never commit or paste secrets: `.env`, `callbard.env`, `data/state.json`, `data/recovery-key.txt`, access tokens. Check logs before attaching them.

The maintainer reviews and merges every pull request.
