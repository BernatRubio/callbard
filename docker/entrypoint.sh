#!/bin/sh
set -e

# Started as root (the image default): make the data directory writable by the
# bot's user, then re-run this script as that user. A bind-mounted ./data is
# often created by Docker as root, or owned by whichever host user made it, and
# users shouldn't need a shell to fix that. With `user:` set in compose, the
# container never runs as root and this is skipped.
if [ "$(id -u)" = "0" ]; then
  data="${DATA_DIR:-/app/data}"
  mkdir -p "$data"
  find "$data" \( ! -user node -o ! -group node \) -exec chown node:node {} +
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups "$0" "$@"
fi

# YouTube breaks old yt-dlp versions, so update on every start. A failed
# update (e.g. no network yet) only warns: the bundled version may still work.
if [ "${YTDLP_AUTO_UPDATE:-true}" = "true" ]; then
  yt-dlp --update --no-warnings >/dev/null 2>&1 || echo "callbard: yt-dlp update failed, using $(yt-dlp --version)" >&2
fi

# exec, so node receives SIGTERM and leaves calls cleanly on `docker stop`.
exec node "$@"
