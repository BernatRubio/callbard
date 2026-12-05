#!/bin/sh
set -e

# YouTube breaks old yt-dlp versions, so update on every start. A failed
# update (e.g. no network yet) only warns: the bundled version may still work.
if [ "${YTDLP_AUTO_UPDATE:-true}" = "true" ]; then
  yt-dlp --update --no-warnings >/dev/null 2>&1 || echo "callbard: yt-dlp update failed, using $(yt-dlp --version)" >&2
fi

# exec, so node receives SIGTERM and leaves calls cleanly on `docker stop`.
exec node "$@"
