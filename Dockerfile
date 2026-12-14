# Debian (glibc), not Alpine: @livekit/rtc-node ships only glibc binaries.
# Every stage is bookworm, so binaries built or copied here match the final
# image's glibc.
# Base images are pinned by digest, so a commit always builds the same image.
# Dependabot updates the pins weekly, and CI smoke-tests each update.
FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS base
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
# TypeScript sources, typings and source maps aren't used at runtime (~20 MB).
RUN pnpm install --frozen-lockfile --prod \
  && find node_modules/.pnpm -type f \
       \( -name '*.ts' -o -name '*.mts' -o -name '*.cts' -o -name '*.map' \) -delete

# A minimal ffmpeg: only what decoding YouTube audio (WebM/Opus, M4A/AAC, and a
# few fallbacks) from a pipe into raw PCM needs, plus what yt-dlp needs to
# download live streams with it (HLS over HTTPS in, MPEG-TS out). Debian's
# ffmpeg package brings ~400 MB of video, device and display libraries.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS ffmpeg
ARG FFMPEG_VERSION=9.1
ARG FFMPEG_SHA256=0ac7c9b9806b58eda00a528dcba316a2f33d291d949438900efa811d04b051bd
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates curl libssl-dev pkg-config \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSL "https://github.com/FFmpeg/FFmpeg/archive/refs/tags/n${FFMPEG_VERSION}.tar.gz" -o ffmpeg.tar.gz \
  && echo "${FFMPEG_SHA256}  ffmpeg.tar.gz" | sha256sum -c - \
  && tar -xzf ffmpeg.tar.gz --strip-components=1 \
  && rm ffmpeg.tar.gz
# Without OpenSSL's shared libraries to link to, ffmpeg includes the static
# ones: the final image has no OpenSSL.
RUN rm /usr/lib/*/libssl.so /usr/lib/*/libcrypto.so \
  && ./configure \
      --disable-everything --disable-autodetect --disable-doc --disable-debug \
      --disable-ffplay --disable-ffprobe --disable-x86asm \
      --disable-avdevice --disable-swscale \
      --enable-openssl --enable-version3 --pkg-config-flags=--static \
      --enable-protocol=pipe,file,http,https,tcp,tls,crypto \
      --enable-demuxer=matroska,mov,ogg,mp3,aac,flac,wav,mpegts,hls \
      --enable-parser=opus,aac,aac_latm,mpegaudio,vorbis,flac \
      --enable-decoder=opus,aac,aac_latm,mp3float,mp3,vorbis,flac,pcm_s16le \
      --enable-filter=aresample,aformat,anull,abuffer,abuffersink \
      --enable-encoder=pcm_s16le \
      --enable-muxer=pcm_s16le,mpegts \
  && make -j"$(nproc)" ffmpeg \
  && strip ffmpeg

# Standalone yt-dlp (it bundles its own Python).
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS yt-dlp
ARG TARGETARCH
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
RUN mkdir /opt/yt-dlp \
  && case "$TARGETARCH" in \
       amd64) asset=yt-dlp_linux ;; \
       arm64) asset=yt-dlp_linux_aarch64 ;; \
       *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
     esac \
  && curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/$asset" -o /opt/yt-dlp/yt-dlp \
  && chmod 755 /opt/yt-dlp/yt-dlp

# Plain Debian plus the node binary: the node image's npm, yarn, corepack and
# headers aren't needed at runtime.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN groupadd --gid 1000 node \
  && useradd --uid 1000 --gid node --shell /bin/sh --create-home node
# rtc-node's native library connects to LiveKit with the system's root
# certificates, so the CA bundle is required (without it the bot can't join a
# call). Only the bundle file is copied: the ca-certificates package would also
# pull in openssl.
COPY --from=yt-dlp /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=base /usr/local/bin/node /usr/local/bin/node
COPY --from=ffmpeg /src/ffmpeg /usr/local/bin/ffmpeg
# Owned by the bot's user, so yt-dlp can update itself on start (YouTube
# breaks old versions).
COPY --from=yt-dlp --chown=node:node /opt/yt-dlp /opt/yt-dlp
ENV PATH="/opt/yt-dlp:$PATH"

WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY docker/entrypoint.sh /usr/local/bin/callbard-entrypoint

# The bot's state (access token, recovery key) lives in /app/data, the
# default DATA_DIR. Mount a volume there.
RUN mkdir -p /app/data && chown node:node /app/data
# SSL_CERT_FILE: ffmpeg's OpenSSL looks for root certificates elsewhere.
ENV NODE_ENV=production \
    XDG_CACHE_HOME=/app/data/cache \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
VOLUME /app/data

# No `USER node`: the entrypoint starts as root only to fix the data volume's
# ownership, then drops to `node` before running anything else.
ENTRYPOINT ["callbard-entrypoint"]
CMD ["dist/index.js"]
