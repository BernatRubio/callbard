# Send every audio packet twice, through a relay inside the bot

Each audio packet carries 20 ms of music, so every packet lost between the bot and LiveKit is a small pop for everyone in the call. Nothing in our stack covers for it: LiveKit's Rust SDK turns redundant audio (RED) off for encrypted tracks, whatever `red` is set to, and a resent packet often arrives after its turn to play.

So the bot sends every audio packet twice, 40 ms apart, and LiveKit ignores the copy it doesn't need. `@livekit/rtc-node` has no setting for this and doesn't expose its packets. It can use a TURN server, though, so the bot runs a small one for itself (`src/call/mediaRelay.ts`), makes rtc-node connect only through it, and the relay sends the copies. Packets stay encrypted: the relay never sees a media key. It runs in a worker thread, so that work on the main thread can't delay audio. It listens on 127.0.0.1, so only this machine can reach it, and the call survives a change of the machine's network address.

In a local test with bursts of loss, this cut the sound listeners missed from 1.7% to 0.9% at 2% loss, and from 12% to 5% at 13%.

## Consequences

- The bot's upload doubles, to about 0.3 Mbit/s per call. `SEND_AUDIO_TWICE=false` turns it off.
- The relay only does UDP over IPv4. If the bot can't connect through it, it connects the normal way, which can also use TCP. That first attempt takes 30 s to fail, so on such a network every join is slow until the setting is off.
- If the relay stops during a call, the call is lost at once, because rtc-node would otherwise spend over a minute trying to reconnect through it.
- It doesn't help when the connection stops for longer than 40 ms, and only covers the way from the bot to LiveKit, not from LiveKit to each listener.

**When upgrading rtc-node:** check that the log still says `sendTwice: true` when the bot connects. Drop the relay if rtc-node can send encrypted audio with redundancy that every Element Call client can play.

## Considered Options

- **Resending lost packets (NACK)**, which rtc-node 1.2.4 does for encrypted audio. In real calls the resent packets mostly arrived too late, and the music stopped for longer.
- **Forcing RED on.** It needs a patched native library, and Firefox can't play RED, so listeners using it would hear nothing.
- **A longer delay or a third copy.** Three copies covered a little more loss in the same test, for half as much upload again.
