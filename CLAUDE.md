# callbard

callbard is an open-source Matrix bot that joins a room's call (Element Call / MatrixRTC) in end-to-end encrypted rooms and plays YouTube music into it. It should work on any homeserver with an Element Call backend; matrix.org and a Raspberry Pi 4 are tested examples. Keep docs, defaults and code general, never tied to one person's setup.

- Use **pnpm** for everything (`pnpm add`, `pnpm exec`, `pnpm dlx`, `pnpm patch`). Scripts are in `package.json`.
- Use the vocabulary in `GLOSSARY.md` (call, call membership, media key, track, queue, player…).
- Read `docs/adr/` before changing how the bot joins calls, handles encryption or logs in, and before upgrading `matrix-js-sdk` or `@livekit/rtc-node`.
- Setup, deployment and troubleshooting for users are in `README.md`.

## Layout

- `src/player/`: commands and playback: parsing, replies, queue, pause, volume, idle timeout, prefetch. `Player.run(command, sender)` carries out a command and returns its reply. It's pure; the call, track lookup and decoder are injected (`CallConnection`, `resolveTracks`, `Decoder`), so player tests use fakes and drive it through commands. Put new commands and playback behaviour here, test-first. Joining and leaving the room's call, one call at a time, is `RoomCall`'s job (`roomCall.ts`), tested through the Player.
- `src/call/`: `CallSession` (`rtcSession.ts`) is the player's `CallConnection`: MatrixRTC membership and media keys, plus the encrypted LiveKit publisher (`livekit.ts`).
- `src/matrix/`: login, encryption, invites. `src/bot.ts` turns room messages into commands for each room's `Player` and sends its replies and announcements. It is given how to make a room's Player; `src/index.ts` wires in the real adapters (`CallSession`, yt-dlp, ffmpeg). Bot and player tests share the fakes in `src/player/fakes.test-support.ts`, which the build leaves out.
- `src/audio/`: a `Decoder` runs `yt-dlp | ffmpeg` and hands out the track's 10 ms frames of 48 kHz stereo audio; reading them throws yt-dlp's or ffmpeg's error after the last frame. Its tests run the stand-ins in `src/audio/testdata/` instead of the real tools.
- `src/spike.ts`: plays a 440 Hz tone into a real call. It's the end-to-end check for the call path.
- `Dockerfile`, `docker/entrypoint.sh`, `compose.yaml`: the multi-arch image published to GHCR by `.github/workflows/docker.yml`. It must stay on a glibc base (rtc-node has no musl binaries) and update yt-dlp on start. It starts as root only to make the data volume owned by `node`, then drops to `node`, so users never need to `chown` it. Its ffmpeg is built from source with only the audio demuxers, parsers and decoders listed in the `Dockerfile`: if a track's format fails to decode only in Docker, add it there. Keep `/etc/ssl/certs/ca-certificates.crt` in the image: rtc-node's native code connects to LiveKit with the system's root certificates, unlike node and yt-dlp.

## Verifying changes

`pnpm test`, `pnpm typecheck` and `pnpm lint` must pass. Unit tests can't prove that Element can decrypt and play the audio. After touching `src/call/` or upgrading `matrix-js-sdk` or `@livekit/rtc-node`, ask the user to:
1. stop the bot, then run `pnpm build && pnpm spike '<room id>'` with a call open in Element;
2. confirm they hear the tone.

After touching the `Dockerfile`, `docker/` or anything the image copies in, and always before tagging a release with image changes:
1. `docker build -t callbard:dev . && docker/smoke-test.sh callbard:dev` must pass (CI runs it on amd64 and arm64 before pushing). Add a check to `docker/smoke/check.mjs` for anything new the image must provide.
2. Ask the user to run that image with their `.env` (`docker run --rm -it --env-file .env -v "$PWD/data:/app/data" callbard:dev`), send `!play` in a call, and confirm they hear it. Don't tag the release until they have.

## Gotchas

- **Read the installed typings, not docs or memory, for the MatrixRTC API.** It changes between releases; for example, `session.join(identity, transports, config)` replaced `joinRoomSession`. Look in `node_modules/matrix-js-sdk/lib/matrixrtc/*.d.ts`.
- **matrix-js-sdk has no `exports` map.** Import submodules by file path, such as `matrix-js-sdk/lib/matrixrtc/index.js` and `matrix-js-sdk/lib/crypto-api/index.js`.
- **`@livekit/rtc-node` is pinned and patched** (ADR-0004).
  - `KeyProvider.setKey(identity, index, key)` takes key bytes only because of `patches/@livekit__rtc-node@1.2.3.patch`.
  - The provider is reached through the private `room.e2eeManager.keyProvider`.
  - The key-provider options in `ELEMENT_CALL_KEY_PROVIDER_OPTIONS` must keep matching Element Call's, or listeners hear nothing.
- **Give every audio frame its own `ArrayBuffer`** (byteOffset 0). rtc-node misreads views into a larger buffer.
- **TypeScript is held at ~6.0** because typescript-eslint doesn't support 7 yet.
- **The bot keeps its device across restarts** (ADR-0005): its Rust crypto store lives in `fake-indexeddb` and `StateStore` saves it to `data/crypto-store`. `data/state.json` (an access token), `data/crypto-store` (the device's keys) and `data/recovery-key.txt` are secrets: keep them out of logs, commits and replies. The bot and `pnpm spike` share the device, so never run them at the same time.
- **yt-dlp needs `--js-runtimes node`** for YouTube. When resolving or streaming breaks, update yt-dlp before changing code.

## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
