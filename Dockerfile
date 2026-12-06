# Debian (glibc), not Alpine: @livekit/rtc-node ships only glibc binaries.
FROM node:24-bookworm-slim AS base
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod

FROM node:24-bookworm-slim
ARG TARGETARCH
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

# Standalone yt-dlp in a directory the bot's user owns, so it can update itself
# on start (YouTube breaks old versions).
RUN mkdir /opt/yt-dlp \
  && case "$TARGETARCH" in \
       amd64) asset=yt-dlp_linux ;; \
       arm64) asset=yt-dlp_linux_aarch64 ;; \
       *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
     esac \
  && curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/$asset" -o /opt/yt-dlp/yt-dlp \
  && chmod 755 /opt/yt-dlp/yt-dlp \
  && chown -R node:node /opt/yt-dlp
ENV PATH="/opt/yt-dlp:$PATH"

WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY docker/entrypoint.sh /usr/local/bin/callbard-entrypoint

# The bot's state (access token, recovery key) lives in /app/data, the
# default DATA_DIR. Mount a volume there.
RUN mkdir -p /app/data && chown node:node /app/data
ENV NODE_ENV=production \
    XDG_CACHE_HOME=/app/data/cache
VOLUME /app/data

# No `USER node`: the entrypoint starts as root only to fix the data volume's
# ownership, then drops to `node` before running anything else.
ENTRYPOINT ["callbard-entrypoint"]
CMD ["dist/index.js"]
