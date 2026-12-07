import {
  EventType,
  KnownMembership,
  MatrixEventEvent,
  MsgType,
  RoomEvent,
  type IRoomTimelineData,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from "matrix-js-sdk";
import { startDecoder } from "./audio/pipeline.js";
import { resolveTracks } from "./audio/youtube.js";
import { CallSession } from "./call/rtcSession.js";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import { parseCommand } from "./player/commands.js";
import { Player } from "./player/player.js";

/**
 * How long to wait for the room key of a message the bot couldn't decrypt. After a restart it comes from
 * the key backup; otherwise the sender's key can arrive just after the message. Later than this, the
 * sender has probably sent the command again.
 */
const LATE_KEY_TIMEOUT_MS = 10_000;

/** Turns room messages into commands for each room's Player, and sends its replies and announcements. */
export class MusicBot {
  private readonly players = new Map<string, Player>();
  private readonly startedAt = Date.now();

  constructor(
    private readonly client: MatrixClient,
    private readonly cfg: Config,
    private readonly log: Logger,
  ) {}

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
      if (!(await decryptedLater(event, LATE_KEY_TIMEOUT_MS))) {
        this.log.warn({ roomId: room.roomId, sender: event.getSender() }, "could not decrypt a message");
        return;
      }
      this.log.info({ roomId: room.roomId, sender: event.getSender() }, "decrypted a message once its room key arrived");
    }
    if (event.getType() !== EventType.RoomMessage) return;
    const content = event.getContent<{ msgtype?: string; body?: unknown; "m.relates_to"?: { rel_type?: string } }>();
    if (content.msgtype !== MsgType.Text || typeof content.body !== "string") return;
    if (content["m.relates_to"]?.rel_type === "m.replace") return; // ignore edits

    const parsed = parseCommand(content.body);
    if (!parsed) return;
    if (!parsed.ok) return this.send(room, parsed.error);

    const sender = event.getSender()!;
    this.log.info({ roomId: room.roomId, sender, command: parsed.command }, "command");
    try {
      const reply = await this.playerFor(room).run(parsed.command, sender);
      if (reply) this.send(room, reply);
    } catch (err) {
      this.log.error({ err, command: parsed.command }, "command failed");
      this.send(room, `Something went wrong: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private playerFor(room: Room): Player {
    let player = this.players.get(room.roomId);
    if (!player) {
      const log = this.log.child({ roomId: room.roomId });
      player = new Player({
        openCall: () => new CallSession(this.client, room, log),
        resolveTracks: (query) => resolveTracks(query, this.cfg.ytdlpPath),
        startDecoder: (url) => startDecoder(url, this.cfg.ytdlpPath, this.cfg.ffmpegPath),
        announce: (text) => this.send(room, text),
        idleTimeoutMs: this.cfg.idleTimeoutMs,
        defaultVolume: this.cfg.defaultVolume,
        log,
      });
      this.players.set(room.roomId, player);
    }
    return player;
  }

  /** Sends a reply or an announcement to the room. */
  private send(room: Room, text: string): void {
    this.client
      .sendNotice(room.roomId, text)
      .catch((err: unknown) => this.log.warn({ err, roomId: room.roomId }, "failed to send a message"));
  }
}

/** Waits for the SDK to decrypt the event again, which it does when the event's room key arrives. */
function decryptedLater(event: MatrixEvent, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (decrypted: boolean) => {
      clearTimeout(timer);
      event.off(MatrixEventEvent.Decrypted, onDecrypted);
      resolve(decrypted);
    };
    const onDecrypted = () => {
      if (!event.isDecryptionFailure()) finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    event.on(MatrixEventEvent.Decrypted, onDecrypted);
  });
}
