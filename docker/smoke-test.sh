#!/bin/sh
# Runs docker/smoke/check.mjs inside a built image, through the real
# entrypoint (so it also checks the switch from root to the node user).
#
#   docker/smoke-test.sh IMAGE [PLATFORM]
#   docker/smoke-test.sh callbard:dev
#   docker/smoke-test.sh callbard:dev linux/arm64
set -eu

image="$1"
platform="${2:-}"
smoke="$(cd "$(dirname "$0")/smoke" && pwd)"

exec docker run --rm \
  ${platform:+--platform "$platform"} \
  -e YTDLP_AUTO_UPDATE=false \
  -v "$smoke:/app/smoke:ro" \
  "$image" smoke/check.mjs
