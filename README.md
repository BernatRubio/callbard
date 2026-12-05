# callbard

Music bot for Matrix calls. callbard joins a room's call (Element Call / MatrixRTC) and plays music from YouTube to everyone in it.

- Works in end-to-end encrypted rooms. The call audio is end-to-end encrypted too.
- `!play <YouTube URL or search>` queues a song. A playlist link queues every song in it.
- Runs anywhere Node 24 runs (Linux x64/arm64, macOS). It is light enough for a Raspberry Pi 4, and a systemd guide is included.

## Requirements

- A Matrix account for the bot, on a homeserver that:
  - allows password login;
  - advertises an Element Call (LiveKit) backend, via `org.matrix.msc4143.rtc_foci` in `.well-known/matrix/client` or `/_matrix/client/v1/rtc/transports`.

  matrix.org meets both. If Element Call works on your homeserver, the bot should too.
- Node 24+, [pnpm](https://pnpm.io), ffmpeg and [yt-dlp](https://github.com/yt-dlp/yt-dlp).
- Listeners use an Element client with Element Call (Element Web/Desktop, Element X).

## Commands

| Command | What it does |
|---|---|
| `!play <URL or search>` | Queue a song or playlist, joining the call if needed (aliases: `!p`) |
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

The bot leaves the call after `IDLE_TIMEOUT_SECONDS` (default 5 min) if nothing is playing, or if nobody else is in the call. It only accepts invites from users in `ALLOWED_INVITERS`. Anyone in a room it has joined can use the commands.

## Setup

### 1. Bot account

1. Create an account for the bot on your homeserver, for example with [Element Web](https://app.element.io).
2. If Element offers to set up recovery, either skip it or save the recovery key it shows you.
   - **Skipped:** on first start the bot sets up encryption itself. It saves a new recovery key to `data/recovery-key.txt`. Back that file up.
   - **Saved:** put the key in `MATRIX_RECOVERY_KEY`.
3. Log out of Element as the bot.

### 2. Configuration

```sh
cp .env.example .env
chmod 600 .env
```

Fill in at least these:
- `MATRIX_USER_ID`
- `MATRIX_PASSWORD`
- `ALLOWED_INVITERS`: comma-separated Matrix IDs that may invite the bot

`MATRIX_HOMESERVER_URL` is the client API URL of the bot's homeserver: the `m.homeserver.base_url` in `https://<server>/.well-known/matrix/client`. For matrix.org it is `https://matrix-client.matrix.org`.

### 3. Run

On macOS: `brew install ffmpeg yt-dlp`. On Linux, see the server install below.

```sh
pnpm install
pnpm build
pnpm start
```

Invite the bot to a room, start a call in Element, and send `!play never gonna give you up`.

## Linux server install (systemd)

These steps are for Debian, Ubuntu and Raspberry Pi OS, on x64 or arm64. On a Raspberry Pi, use the **64-bit** OS: LiveKit has no 32-bit ARM binaries.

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
- **Call:** the bot joins with matrix-js-sdk's `MatrixRTCSession` in Element Call's compatibility mode. It announces itself with an `org.matrix.msc3401.call.member` state event, and media keys are exchanged as encrypted to-device messages.
- **LiveKit:**
  - It gets a LiveKit token from the homeserver's token service (`/sfu/get`).
  - It publishes one encrypted audio track with `@livekit/rtc-node`, using the same key settings as Element Call: HKDF, a key ring of 256 and a ratchet window of 10.
  - `patches/@livekit__rtc-node@1.2.3.patch` fixes `KeyProvider.setKey` so it passes the key bytes ([livekit/node-sdks#741](https://github.com/livekit/node-sdks/issues/741)). Drop the patch once that is fixed upstream.
- **Audio:**
  - `yt-dlp -o - | ffmpeg` decodes to 48 kHz stereo 16-bit PCM.
  - The PCM is cut into 10 ms frames, the volume is applied, and the frames are sent to LiveKit.
  - Pausing simply stops reading from ffmpeg.

## Troubleshooting

- **The bot doesn't reply in an encrypted room.** Restarting creates a new device. Senders' clients pick it up within a few seconds; send the command again.
- **"already has encryption set up … no recovery key"**: set `MATRIX_RECOVERY_KEY`. If the key is lost, reset encryption for the bot account in Element (Settings → Encryption) and use the new key.
- **Can't join the call (state event forbidden).** In older rooms, sending `org.matrix.msc3401.call.member` can need moderator power. Lower that event's required power level, or create the room with a recent Element.
- **YouTube errors** ("Sign in to confirm…", missing formats): run `sudo /usr/local/bin/yt-dlp -U`. YouTube changes often, and old yt-dlp versions break.
- **Ghost bot in a call after a crash:** the bot doesn't use delayed events (many homeservers, including matrix.org, don't support them), so a crashed bot's membership lingers until it expires (15 min). The bot also clears its old memberships when it starts.

## Development

```sh
pnpm test        # vitest
pnpm typecheck
pnpm lint
pnpm build && pnpm spike '!roomid:example.org'   # call test: plays a 440 Hz tone
```

## License

[MIT](LICENSE)
