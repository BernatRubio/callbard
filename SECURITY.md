# Security policy

## Reporting a vulnerability

Please **don't open a public issue**. Report it privately through GitHub: [Report a vulnerability](https://github.com/BernatRubio/callbard/security/advisories/new).

Include what an attacker can do, how to reproduce it, and the version or commit you tested. Once a fix is released, the advisory is published with credit to you unless you'd rather stay anonymous.

## Supported versions

Fixes go into `main` and the next release. Only the latest release is supported.

## What counts

callbard logs in as a Matrix account and holds secrets for it, so for example:

- leaking the access token (`data/state.json`), the recovery key (`data/recovery-key.txt`) or the password, e.g. through logs or bot replies;
- getting the bot to join a room without an invite from someone in `ALLOWED_INVITERS`;
- making the bot run unintended commands or pass unintended options to `yt-dlp` or `ffmpeg` through a chat command;
- weakening the end-to-end encryption of messages or call audio.

Problems in yt-dlp, ffmpeg, matrix-js-sdk or LiveKit themselves belong with those projects. Tell us anyway if callbard needs to react, e.g. by raising a minimum version.
