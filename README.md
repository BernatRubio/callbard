# callbard: a self-hosted music bot for Matrix calls

[![CI](https://github.com/BernatRubio/callbard/actions/workflows/ci.yml/badge.svg)](https://github.com/BernatRubio/callbard/actions/workflows/ci.yml)
[![Docker image](https://github.com/BernatRubio/callbard/actions/workflows/docker.yml/badge.svg)](https://github.com/BernatRubio/callbard/pkgs/container/callbard)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A private, self-hosted alternative to Discord music bots, for Matrix.** callbard joins a room's call (Element Call / MatrixRTC) and plays music from YouTube to everyone in it, end-to-end encrypted.

Invite the bot to a Matrix room, start a call, and type `!play` followed by a song name or a YouTube link. Everyone in the call hears the same music at the same time, and nobody has to share their screen or their computer's audio. You run the bot yourself, with its own Matrix account, on any machine you own, from a VPS to a Raspberry Pi at home.

## Why callbard

- **Private.** It works in end-to-end encrypted rooms, and the call audio is end-to-end encrypted with the same media keys as Element Call. The call server (LiveKit) only relays encrypted audio. There is no telemetry and no hosted bot service: commands and replies are ordinary Matrix messages in your room. The only outside service is YouTube, which sees requests from the bot's server, not from listeners.
- **Self-hosted.** It runs on your own hardware with Docker (x64 and arm64) or Node 24, and is light enough for a Raspberry Pi 4. A systemd guide is included. It works with any homeserver that has an Element Call backend, so you control its account, its data and when it updates.
- **Simple.** `!play` takes a YouTube link, a search or a whole playlist. There's a queue, pause, skip and volume, and the bot leaves the call by itself when it's idle.
- **Open source.** MIT-licensed TypeScript. Contributions are welcome.

## Supported clients

Listeners join from any Matrix client that supports **MatrixRTC** calls, the kind Element Call uses. Clients that only have 1:1 or Jitsi calls use a different system and can't hear the bot.

| Client | Platforms | Status with callbard |
|---|---|---|
| [Element](https://element.io/download) Web / Desktop | Web, Windows, macOS, Linux | ✅ Works |
| [Element X](https://element.io/download) | iOS, Android | ✅ Works |
| [Cinny](https://cinny.in) | Web, Windows, macOS, Linux | ✅ Works |
| [Sable](https://sable.moe) | Web, Windows, macOS, Linux, iOS, Android | ✅ Works |
| [FluffyChat](https://fluffy.chat) | Web, Linux, iOS, Android | ❌ Doesn't work |
| [Lightning](https://www.lightning-matrix.org) | Windows, macOS, Linux | ❔ Not tested yet |

The list comes from [matrix.org's client directory](https://matrix.org/ecosystem/clients/), filtered by "Voice and Video Calls (MatrixRTC)", plus other clients that have been tried. Tried callbard with another client? Say how it went in [Discussions](https://github.com/BernatRubio/callbard/discussions) so this table stays accurate.

## Requirements

- A Matrix account for the bot, on a homeserver that:
  - allows password login;
  - advertises an Element Call (LiveKit) backend, via `org.matrix.msc4143.rtc_foci` in `.well-known/matrix/client` or MSC4143's `rtc/transports` endpoint.

  matrix.org meets both. If Element Call works on your homeserver, the bot should too.
- Either Docker (the image includes everything else), or Node 24+, [pnpm](https://pnpm.io), ffmpeg and [yt-dlp](https://github.com/yt-dlp/yt-dlp).
- Listeners use a client with MatrixRTC calls (see [Supported clients](#supported-clients)).

## Commands

| Command | What it does |
|---|---|
| `!play <URL or search>` | Queue a song or playlist, joining the call if needed (aliases: `!p`) |
| `!playnext <URL or search>` | Like `!play`, but the song or playlist plays next instead of at the end of the queue (alias: `!pn`) |
| `!join` | Join the room's call |
| `!pause` / `!resume` | Pause or resume |
| `!skip` | Skip the current song |
| `!stop` | Stop, clear the queue and leave the call |
| `!np` | Show what's playing |
| `!queue` | List upcoming songs (alias: `!q`) |
| `!remove <n>` | Remove song n from the queue |
| `!clear` | Empty the queue; the current song keeps playing |
| `!volume [0-100]` | Show or set the volume |
| `!help` | List commands |

A live stream doesn't end by itself: the songs after it wait until someone sends `!skip`.

The bot leaves the call after `IDLE_TIMEOUT_SECONDS` (default 5 min) if nothing is playing, or if nobody else is in the call. It only accepts invites from users in `ALLOWED_INVITERS`. Anyone in a room it has joined can use the commands.

## Setup

### 1. Bot account

1. Create an account for the bot on your homeserver, for example with [Element Web](https://app.element.io).
2. If Element offers to set up recovery, either skip it or save the recovery key it shows you.
   - **Skipped:** on first start the bot sets up encryption itself. It saves a new recovery key to `data/recovery-key.txt`. Back that file up.
   - **Saved:** put the key in `MATRIX_RECOVERY_KEY`.
3. Log out of Element as the bot.

### 2. Get callbard

**With Docker** (recommended; images for x64 and arm64, including Raspberry Pi), no clone needed:

```sh
mkdir callbard && cd callbard
curl -fsSLO https://raw.githubusercontent.com/BernatRubio/callbard/main/compose.yaml
curl -fsSL https://raw.githubusercontent.com/BernatRubio/callbard/main/.env.example -o callbard.env
chmod 600 callbard.env
mkdir -m 700 data
```

**From source:** on macOS, `brew install ffmpeg yt-dlp`; on Linux, see the [server install](#linux-server-install-systemd) below.

```sh
git clone https://github.com/BernatRubio/callbard.git && cd callbard
pnpm install
pnpm build
cp .env.example .env
chmod 600 .env
```

### 3. Configuration

Fill in `callbard.env` (Docker) or `.env` (from source), at least these:
- `MATRIX_USER_ID`
- `MATRIX_PASSWORD`
- `ALLOWED_INVITERS`: comma-separated Matrix IDs that may invite the bot

`MATRIX_HOMESERVER_URL` is the client API URL of the bot's homeserver: the `m.homeserver.base_url` in `https://<server>/.well-known/matrix/client`. For matrix.org it is `https://matrix-client.matrix.org`.

### 4. Run

```sh
# Docker
docker compose up -d
docker compose logs -f

# From source
pnpm start
```

The container keeps its state in `./data` and runs the bot as user 1000; on start it makes `./data` owned by that user, so no manual `chown` is needed. To update, run `docker compose pull && docker compose up -d`; the container also updates yt-dlp each time it starts (set `YTDLP_AUTO_UPDATE=false` to turn that off).

Invite the bot to a room, start a call in Element, and send `!play never gonna give you up`.

## Linux server install (systemd)

For running without Docker. These steps are for Debian, Ubuntu and Raspberry Pi OS, on x64 or arm64. On a Raspberry Pi, use the **64-bit** OS: LiveKit has no 32-bit ARM binaries.

```sh
# System packages, Node 24, pnpm (via corepack)
sudo apt update && sudo apt install -y ffmpeg git curl
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
sudo corepack enable

# yt-dlp standalone binary (updated daily by the timer below)
# arm64 (e.g. Raspberry Pi): yt-dlp_linux_aarch64   x64: yt-dlp_linux
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux_aarch64 -o /usr/local/bin/yt-dlp
sudo chmod 755 /usr/local/bin/yt-dlp

# Service user and code
sudo useradd --system --home-dir /opt/callbard --shell /usr/sbin/nologin callbard
sudo git clone https://github.com/BernatRubio/callbard.git /opt/callbard
sudo chown -R callbard:callbard /opt/callbard
cd /opt/callbard
sudo -u callbard pnpm install --frozen-lockfile
sudo -u callbard pnpm build

# Config (see "Configuration" above)
sudo -u callbard cp .env.example .env
sudo -u callbard chmod 600 .env
sudo -u callbard nano .env
sudo -u callbard mkdir -p data

# systemd
sudo cp deploy/callbard.service deploy/yt-dlp-update.service deploy/yt-dlp-update.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now callbard yt-dlp-update.timer
journalctl -u callbard -f
```

To update the bot itself:

```sh
cd /opt/callbard
sudo -u callbard git pull
sudo -u callbard pnpm install --frozen-lockfile
sudo -u callbard pnpm build
sudo systemctl restart callbard
```

## How it works

- **Matrix:** matrix-js-sdk with its Rust crypto.
  - In Node the crypto store lives only in memory, so the bot logs in as a **new device on every start**.
  - It logs the previous device out using the access token saved in `data/state.json`.
  - It cross-signs the new device with keys loaded from secret storage using the recovery key, so Element treats it as verified.
  - It loads the key backup's key from secret storage too. Until senders' clients notice the restart, they encrypt for the previous device, and the bot fetches those room keys from the account's key backup. If the account has no key backup, the bot creates one.
- **Call:** the bot joins with matrix-js-sdk's `MatrixRTCSession` in Element Call's compatibility mode. It announces itself with an `org.matrix.msc3401.call.member` state event, and media keys are exchanged as encrypted to-device messages.
- **LiveKit:**
  - It gets a LiveKit token from the homeserver's token service (`/sfu/get`).
  - It publishes one encrypted audio track with `@livekit/rtc-node`, using the same key settings as Element Call: HKDF, a key ring of 256 and a ratchet window of 10.
  - `patches/@livekit__rtc-node@1.2.3.patch` fixes `KeyProvider.setKey` so it passes the key bytes ([livekit/node-sdks#741](https://github.com/livekit/node-sdks/issues/741)). Drop the patch once that is fixed upstream.
  - It sends every audio packet twice, 40 ms apart, so that a lost one isn't heard as a pop. The copies come from a small relay inside the bot that its LiveKit connection goes through.
- **Audio:**
  - `yt-dlp -o - | ffmpeg` decodes to 48 kHz stereo 16-bit PCM.
  - The PCM is cut into 10 ms frames, the volume is applied, and the frames are sent to LiveKit.
  - Pausing simply stops reading from ffmpeg.

## Troubleshooting

- **The bot doesn't reply in an encrypted room, and its log says `could not decrypt a message`.** Each start creates a new device, and senders' clients keep encrypting for the old one until they notice. The bot reads those messages with keys from the account's key backup. If its log says `can't use the key backup`, it can't: send the command again, since clients pick up the new device within a few seconds.
- **"already has encryption set up … no recovery key"**: set `MATRIX_RECOVERY_KEY`. If the key is lost, reset encryption for the bot account in Element (Settings → Encryption) and use the new key.
- **Can't join the call (state event forbidden).** In older rooms, sending `org.matrix.msc3401.call.member` can need moderator power. Lower that event's required power level, or create the room with a recent Element.
- **YouTube errors** ("Sign in to confirm…", missing formats): update yt-dlp. With Docker, `docker compose restart` (it updates on start); with systemd, `sudo /usr/local/bin/yt-dlp -U`. YouTube changes often, and old yt-dlp versions break.
- **The bot takes 30 s to join, and its log says `can't send audio twice on this network`.** Sending audio twice needs UDP over IPv4, so the bot tried that first and then connected the normal way. Set `SEND_AUDIO_TWICE=false` to skip the first try.
- **Short stops in the music.** The bot covers for single lost packets, not for a connection that is full or drops out. Check that nothing else is filling the upload of the network the bot runs on. If the upload is very slow, `SEND_AUDIO_TWICE=false` halves what the bot uses.
- **Ghost bot in a call after a crash:** the bot doesn't use delayed events (many homeservers, including matrix.org, don't support them), so a crashed bot's membership lingers until it expires (15 min). The bot also clears its old memberships when it starts.

## Development

```sh
pnpm test        # vitest
pnpm typecheck
pnpm lint
pnpm build && pnpm spike '!roomid:example.org'   # call test: plays a 440 Hz tone
docker compose run --rm callbard dist/spike.js '!roomid:example.org'   # the same, in Docker
docker build -t callbard:dev . && docker/smoke-test.sh callbard:dev   # image check: TLS, ffmpeg, yt-dlp, crypto
```

Stop the bot before a call test (with Docker, `docker compose stop`). Both use the same account and `data` directory, so each would log the other out.

## Contributing

Contributions are welcome! Read [CONTRIBUTING.md](CONTRIBUTING.md) to get started. Ask questions in [Discussions](https://github.com/BernatRubio/callbard/discussions), and report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
