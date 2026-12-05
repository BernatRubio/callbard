# TypeScript on Node, not Rust

The bot should run well on small, always-on hardware such as a Raspberry Pi, so Rust was considered for efficiency. We chose TypeScript on Node 24 because the heavy work runs in native code either way: ffmpeg decodes, and `@livekit/rtc-node` wraps LiveKit's Rust SDK for Opus encoding, WebRTC and frame encryption. matrix-js-sdk also ships `MatrixRTCSession`, the same call membership and media-key code Element Call uses. In Rust we would have had to write and maintain that against a moving Element Call. TypeScript also lowers the barrier for contributors.

The cost is about 100–150 MB more RAM and one upstream bug we patch ourselves (ADR-0004). `@livekit/rtc-node` ships prebuilt binaries for Linux x64/arm64, macOS and Windows, so 32-bit ARM is not supported.

## Considered Options

- **Rust** (matrix-rust-sdk + `livekit` crate): uses the fewest resources, and matrix-jukebox (Codeberg) proves it works. It would mean writing MatrixRTC call handling by hand, and builds are slow on small devices.
- **Python** (mautrix/matrix-nio + livekit): its encryption library, libolm, is deprecated, and call signalling would also have to be written by hand.
