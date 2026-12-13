export type Command =
  | { name: "play"; query: string }
  | { name: "playnext"; query: string }
  | { name: "join" }
  | { name: "skip" }
  | { name: "stop" }
  | { name: "pause" }
  | { name: "resume" }
  | { name: "np" }
  | { name: "queue" }
  | { name: "remove"; position: number }
  | { name: "clear" }
  | { name: "volume"; level?: number }
  | { name: "help" };

export type ParseResult = { ok: true; command: Command } | { ok: false; error: string };

const ALIASES: Record<string, Command["name"]> = {
  play: "play",
  p: "play",
  playnext: "playnext",
  pn: "playnext",
  join: "join",
  skip: "skip",
  next: "skip",
  stop: "stop",
  leave: "stop",
  pause: "pause",
  resume: "resume",
  unpause: "resume",
  np: "np",
  nowplaying: "np",
  queue: "queue",
  q: "queue",
  remove: "remove",
  rm: "remove",
  clear: "clear",
  volume: "volume",
  vol: "volume",
  help: "help",
};

export const HELP_TEXT = [
  "callbard commands:",
  "!play <YouTube URL or search> — queue a song or a whole playlist, joining the call if needed",
  "!playnext <YouTube URL or search> — like !play, but plays next instead of at the end of the queue",
  "!join — join the room's call",
  "!pause / !resume — pause or resume playback",
  "!skip — skip the current song",
  "!stop — stop, clear the queue and leave the call",
  "!np — show what's playing",
  "!queue — list upcoming songs",
  "!remove <n> — remove song n from the queue",
  "!clear — empty the queue (the current song keeps playing)",
  "!volume [0-100] — show or set the volume",
].join("\n");

/** Returns null for messages that aren't one of our commands (unknown `!x` may belong to another bot). */
export function parseCommand(body: string): ParseResult | null {
  const match = /^\s*!(\S+)(?:\s+([\s\S]*))?$/.exec(body);
  if (!match) return null;
  const word = match[1]!.toLowerCase();
  if (!Object.hasOwn(ALIASES, word)) return null;
  const name = ALIASES[word]!;
  const arg = (match[2] ?? "").trim();

  switch (name) {
    case "play":
      return arg ? { ok: true, command: { name, query: arg } } : { ok: false, error: "Usage: !play <YouTube URL or search>" };
    case "playnext":
      return arg
        ? { ok: true, command: { name, query: arg } }
        : { ok: false, error: "Usage: !playnext <YouTube URL or search>" };
    case "remove": {
      const position = parseInteger(arg, 1);
      return position !== undefined
        ? { ok: true, command: { name, position } }
        : { ok: false, error: "Usage: !remove <position> (see !queue)" };
    }
    case "volume": {
      if (!arg) return { ok: true, command: { name } };
      const level = parseInteger(arg, 0, 100);
      return level !== undefined
        ? { ok: true, command: { name, level } }
        : { ok: false, error: "Usage: !volume <0-100>" };
    }
    default:
      return { ok: true, command: { name } };
  }
}

/** The whole number written in `s`, if there is one and it lies between `min` and `max`. */
function parseInteger(s: string, min: number, max = Infinity): number | undefined {
  const n = Number(s);
  return /^-?\d+$/.test(s) && n >= min && n <= max ? n : undefined;
}
