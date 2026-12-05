import {
  EventType,
  KnownMembership,
  MsgType,
  RoomEvent,
  type IRoomTimelineData,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from "matrix-js-sdk";
import { startDecoder } from "./audio/pipeline.js";
import { TrackResolver } from "./audio/youtube.js";
import { openCallConnection } from "./call/connection.js";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import { HELP_TEXT, parseCommand, type Command } from "./matrix/commands.js";
import { Player } from "./player/player.js";
import { describeTrack } from "./player/queue.js";

/** Routes chat commands to one Player per room. */
export class MusicBot {
  private readonly players = new Map<string, Player>();
  private readonly resolver: TrackResolver;
  private readonly startedAt = Date.now();

  constructor(
    private readonly client: MatrixClient,
    private readonly cfg: Config,
    private readonly log: Logger,
  ) {
    this.resolver = new TrackResolver(cfg.ytdlpPath);
  }

  start(): void {
    this.client.on(RoomEvent.Timeline, this.onTimeline);
    this.client.on(RoomEvent.MyMembership, this.onMyMembership);
  }

  async stop(): Promise<void> {
    this.client.off(RoomEvent.Timeline, this.onTimeline);
    this.client.off(RoomEvent.MyMembership, this.onMyMembership);
    await Promise.allSettled([...this.players.values()].map((p) => p.stop()));
    this.players.clear();
  }

  private readonly onTimeline = (
    event: MatrixEvent,
    room: Room | undefined,
    toStartOfTimeline: boolean | undefined,
    removed: boolean,
    data: IRoomTimelineData,
  ) => {
    if (!room || toStartOfTimeline || removed || !data.liveEvent) return;
    void this.onEvent(event, room).catch((err: unknown) => this.log.error({ err }, "error handling event"));
  };

  private readonly onMyMembership = (room: Room, membership: string) => {
    if (membership === KnownMembership.Leave || membership === KnownMembership.Ban) {
      const player = this.players.get(room.roomId);
      this.players.delete(room.roomId);
      void player?.stop();
    }
  };

  private async onEvent(event: MatrixEvent, room: Room): Promise<void> {
    if (event.getSender() === this.client.getUserId() || event.getTs() < this.startedAt) return;
    await this.client.decryptEventIfNeeded(event);
    if (event.isDecryptionFailure()) {
      this.log.warn({ roomId: room.roomId, sender: event.getSender() }, "could not decrypt a message");
      return;
    }
    if (event.getType() !== EventType.RoomMessage) return;
    const content = event.getContent<{ msgtype?: string; body?: unknown; "m.relates_to"?: { rel_type?: string } }>();
    if (content.msgtype !== MsgType.Text || typeof content.body !== "string") return;
    if (content["m.relates_to"]?.rel_type === "m.replace") return; // ignore edits

    const parsed = parseCommand(content.body);
    if (!parsed) return;
    if (!parsed.ok) return this.reply(room, parsed.error);

    const sender = event.getSender()!;
    this.log.info({ roomId: room.roomId, sender, command: parsed.command }, "command");
    try {
      await this.run(parsed.command, room, sender);
    } catch (err) {
      this.log.error({ err, command: parsed.command }, "command failed");
      this.reply(room, `Something went wrong: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async run(command: Command, room: Room, sender: string): Promise<void> {
    const player = this.playerFor(room);
    switch (command.name) {
      case "play": {
        const wasIdle = player.state === "idle";
        const resolved = await this.resolver.resolve(command.query);
        if (resolved.length === 0) return this.reply(room, `No results for "${command.query}".`);
        const tracks = resolved.map((t) => ({ ...t, requestedBy: sender }));
        const position = await player.enqueue(tracks);
        if (tracks.length > 1) {
          this.reply(room, `Queued ${tracks.length} songs.`);
        } else if (!wasIdle) {
          this.reply(room, `Queued ${describeTrack(tracks[0]!)} at position ${position}.`);
        } // else the "Now playing" notice says it all
        return;
      }
      case "join":
        if (player.inCall) return this.reply(room, "I'm already in the call.");
        await player.join();
        return this.reply(room, "Joined the call. Use !play to start the music.");
      case "skip": {
        const skipped = player.skip();
        return this.reply(room, skipped ? `Skipped ${skipped.title}.` : "Nothing is playing.");
      }
      case "stop":
        if (!player.inCall) return this.reply(room, "I'm not in the call.");
        await player.stop();
        return this.reply(room, "Stopped and left the call.");
      case "pause":
        return this.reply(room, player.pause() ? "Paused." : "Nothing is playing.");
      case "resume":
        return this.reply(room, player.resume() ? "Resumed." : "Nothing is paused.");
      case "np":
        return this.reply(room, player.nowPlaying());
      case "queue": {
        const current = player.queue.current;
        const header = current ? `Now playing: ${describeTrack(current)}\n\nUp next:\n` : "";
        return this.reply(room, header + player.queue.format());
      }
      case "remove": {
        const removed = player.queue.remove(command.position);
        return this.reply(
          room,
          removed
            ? `Removed ${removed.title}.`
            : `There is no song at position ${command.position}. The queue has ${player.queue.upcoming.length}.`,
        );
      }
      case "clear": {
        const n = player.queue.clear();
        return this.reply(room, n ? `Cleared ${n} song${n === 1 ? "" : "s"} from the queue.` : "The queue is already empty.");
      }
      case "volume":
        if (command.level === undefined) return this.reply(room, `Volume: ${player.volume}`);
        player.setVolume(command.level);
        return this.reply(room, `Volume set to ${command.level}.`);
      case "help":
        return this.reply(room, HELP_TEXT);
    }
  }

  private playerFor(room: Room): Player {
    let player = this.players.get(room.roomId);
    if (!player) {
      const log = this.log.child({ roomId: room.roomId });
      player = new Player({
        openCall: () => openCallConnection(this.client, room, log),
        startDecoder: (url) => startDecoder(url, this.cfg.ytdlpPath, this.cfg.ffmpegPath),
        notify: (text) => this.reply(room, text),
        idleTimeoutMs: this.cfg.idleTimeoutMs,
        defaultVolume: this.cfg.defaultVolume,
        log,
      });
      this.players.set(room.roomId, player);
    }
    return player;
  }

  private reply(room: Room, text: string): void {
    this.client
      .sendNotice(room.roomId, text)
      .catch((err: unknown) => this.log.warn({ err, roomId: room.roomId }, "failed to send reply"));
  }
}
