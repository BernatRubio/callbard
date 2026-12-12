# callbard

A bot that joins a Matrix room's call and plays music from YouTube to everyone in the call, in end-to-end encrypted rooms.

## Matrix and calls

**Bot account**:
The Matrix account the bot logs in as, created by whoever runs the bot.
_Avoid_: bot user, bot identity

**Device**:
One login session of the bot account, with its own encryption keys. The bot uses a new device every time it starts.
_Avoid_: session (overloaded), client

**Call**:
The live audio/video session attached to a room, the one Element shows as the room's call. A room has at most one call.
_Avoid_: voice channel, VC, group call, conference

**Call membership**:
A device's published claim that it is in a room's call. Other clients use it to show who is in the call and who to send media keys to.
_Avoid_: call member event, participant (fine for LiveKit only)

**Call connection**:
The bot's presence in a room's call. The bot joins and leaves it as often as needed, one call at a time: it joins again only once the previous call has left.
_Avoid_: call (that is the room's, shared by everyone in it)

**Media key**:
A per-device secret that encrypts that device's call audio. It is shared only with other devices in the call.
_Avoid_: room key (that encrypts chat messages), call key, E2EE key

**Recovery key**:
The secret that unlocks the bot account's secret storage. From there each new device loads the account's signing keys, to become verified, and the key backup's key.
_Avoid_: security key, passphrase, backup key

**Key backup**:
The account's encrypted copy, on the homeserver, of the room keys its devices have received. A new device uses it to read messages that senders' clients encrypted for the previous one.
_Avoid_: key storage (Element's name in its settings), online backup, secure backup

**Allowed inviter**:
A Matrix user on the allowlist whose invites the bot accepts. Anyone in a room the bot has joined can use commands.
_Avoid_: admin, owner, operator

## Playback

**Command**:
A chat message starting with `!` that the bot acts on, such as `!play` or `!skip`.
_Avoid_: slash command, instruction

**Reply**:
The bot's answer to a command, in the room the command came from.
_Avoid_: response

**Announcement**:
A message the bot sends on its own, not in answer to a command, such as "Now playing" or "Leaving the call".
_Avoid_: notice (every message the bot sends is a Matrix notice), notification

**Track**:
One playable YouTube video. Say "song" in user-facing text.
_Avoid_: video, item, entry

**Current track**:
The track playing now, or paused. It is not part of the queue.
_Avoid_: now-playing item, active song

**Queue**:
The ordered tracks waiting to play after the current track. Positions are 1-based, and position 1 plays next.
_Avoid_: playlist (means a YouTube playlist), list

**Playlist**:
A YouTube playlist or channel link. `!play` with one adds all its tracks to the queue.
_Avoid_: queue, album

**Player**:
The playback state of one room: its current track, queue, volume and whether it is paused.
_Avoid_: session, jukebox

**Idle timeout**:
How long the bot stays in a call with nothing playing, or with nobody else in the call, before it leaves.
_Avoid_: inactivity timer, AFK timeout
