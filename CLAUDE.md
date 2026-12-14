# callbard

callbard is an open-source Matrix bot that joins a room's call (Element Call / MatrixRTC) in end-to-end encrypted rooms and plays YouTube music into it. It should work on any homeserver with an Element Call backend; matrix.org and a Raspberry Pi 4 are tested examples. Keep docs, defaults and code general, never tied to one person's setup.

- Use **pnpm** for everything (`pnpm add`, `pnpm exec`, `pnpm dlx`, `pnpm patch`). Scripts are in `package.json`.
- Use the vocabulary in `GLOSSARY.md` (call, call membership, media key, track, queue, player…).
- Read `docs/adr/` before changing how the bot joins calls, handles encryption or logs in, and before upgrading `matrix-js-sdk` or `@livekit/rtc-node`.
- Setup, deployment and troubleshooting for users are in `README.md`.

## Layout

- `src/player/`: commands and playback: parsing, replies, queue, pause, volume, idle timeout, prefetch. `Player.run(command, sender)` carries out a command and returns its reply. It's pure; the track lookup, the decoder and a way to open the room's call for one join are injected (`resolveTracks`, `Decoder`, `openCall`). The player joins and leaves through its own `RoomCall`, so player tests drive a real `RoomCall` over the fake call in `src/call/fakeCall.testing.ts`, through commands. Put new commands and playback behaviour here, test-first.
- `src/call/`: `RoomCall` (`roomCall.ts`) is the player's call connection. It joins and leaves the room's call one call at a time, because a call still leaving would end the next call's membership. Each join opens a `SingleUseCall`, in production a `CallSession` (`rtcSession.ts`): MatrixRTC membership and media keys, plus the encrypted LiveKit publisher (`livekit.ts`), whose media keys `MediaKeys` (`mediaKeys.ts`) handles behind a narrow port, so it's tested without rtc-node. The LiveKit connection goes through `mediaRelay.ts`, a small TURN server in a worker thread that sends every audio packet twice (ADR-0006). It takes the room's MatrixRTC session and a `Publisher` as dependencies, so its tests use fakes; `openCallSession` wires in the real ones.
- `src/matrix/`: login, encryption, invites. `src/bot.ts` turns room messages into commands for each room's `Player` and sends its replies and announcements.
- `src/index.ts`: starts the bot and builds each room's `Player`, wiring in `openCallSession`, track lookup and decoder. `MusicBot` gets them through a `PlayerFactory`, so bot tests use a fake player.
- `src/shared/`: config and logger, which the other folders import. It imports nothing from the rest of `src/`, so folders never depend on each other both ways.
- `src/audio/`: `yt-dlp | ffmpeg` to 48 kHz stereo s16le, cut into 10 ms frames.
- `src/spike.ts`: plays a 440 Hz tone into a real call. It's the end-to-end check for the call path.
- `Dockerfile`, `docker/entrypoint.sh`, `compose.yaml`: the multi-arch image published to GHCR by `.github/workflows/docker.yml`. It must stay on a glibc base (rtc-node has no musl binaries) and update yt-dlp on start. It starts as root only to make the data volume owned by `node`, then drops to `node`, so users never need to `chown` it. Its ffmpeg is built from source with only the audio demuxers, parsers and decoders listed in the `Dockerfile`: if a track's format fails to decode only in Docker, add it there. It also has HTTPS and HLS, because yt-dlp downloads live streams with ffmpeg. Keep `/etc/ssl/certs/ca-certificates.crt` in the image: rtc-node's native code and ffmpeg connect with the system's root certificates, unlike node and yt-dlp.

## Verifying changes

`pnpm test`, `pnpm typecheck` and `pnpm lint` must pass. Unit tests can't prove that Element can decrypt and play the audio. After touching `src/call/` or upgrading `matrix-js-sdk` or `@livekit/rtc-node`, ask the user to:
1. stop the bot if it's running (it and the spike log each other out), then run `pnpm build && pnpm spike '<room id>'` with a call open in Element;
2. confirm they hear the tone.

After touching the `Dockerfile`, `docker/` or anything the image copies in, and always before tagging a release with image changes:
1. `docker build -t callbard:dev . && docker/smoke-test.sh callbard:dev` must pass (CI runs it on amd64 and arm64 before pushing). Add a check to `docker/smoke/check.mjs` for anything new the image must provide.
2. Ask the user to run that image with their `.env` (`docker run --rm -it --env-file .env -v "$PWD/data:/app/data" callbard:dev`), send `!play` in a call, and confirm they hear it. Don't tag the release until they have.

Exception: a PR that only changes base-image pins in the `Dockerfile` (Dependabot's weekly `base-images` PR, or the same change by hand) can merge once CI's smoke test passes. Step 2 still runs once before the next release with image changes. A change of Node major or Debian release is not a pin bump: it needs both steps.

## Gotchas

- **Read the installed typings, not docs or memory, for the MatrixRTC API.** It changes between releases; for example, `session.join(identity, transports, config)` replaced `joinRoomSession`. Look in `node_modules/matrix-js-sdk/lib/matrixrtc/*.d.ts`.
- **matrix-js-sdk has no `exports` map.** Import submodules by file path, such as `matrix-js-sdk/lib/matrixrtc/index.js` and `matrix-js-sdk/lib/crypto-api/index.js`.
- **`@livekit/rtc-node` is pinned and patched** (ADR-0004).
  - `KeyProvider.setKey(identity, index, key)` takes key bytes only because of `patches/@livekit__rtc-node@1.2.3.patch`.
  - `FrameCryptor.setKeyIndex` works only because the same patch keeps the cryptor's track SID.
  - The provider is reached through the private `room.e2eeManager.keyProvider`.
  - rtc-node's `setKey` doesn't switch which key the bot encrypts with. matrix-js-sdk rotates the bot's media key when members join or leave, so `MediaKeys` switches the bot's frame cryptors to its newest key. Otherwise anyone who joins after a rotation hears nothing.
  - rtc-node ignores a frame's `byteOffset`, so `toAudioFrame` in `livekit.ts` copies a frame that doesn't own its whole `ArrayBuffer`. Send audio through `LivekitPublisher.sendFrame`, not `AudioFrame` directly.
  - The key-provider options in `ELEMENT_CALL_KEY_PROVIDER_OPTIONS` must keep matching Element Call's, or listeners hear nothing.
- **TypeScript is held at ~6.0** because typescript-eslint doesn't support 7 yet.
- **The bot is a new device on every start** (ADR-0003). `data/state.json` (an access token) and `data/recovery-key.txt` are secrets: keep them out of logs, commits and replies.
- **yt-dlp needs `--js-runtimes node`** for YouTube. When resolving or streaming breaks, update yt-dlp before changing code.
- **Kill yt-dlp's process group, not its pid.** The standalone yt-dlp (in the image and the README's install) is a PyInstaller bootloader that runs Python in a child. A child left running keeps the pipe open, so the decoder doesn't end, `!skip`/`!stop` do nothing and later `!play`s only queue. `startDecoder` spawns it `detached` and kills `-pid`.

## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
