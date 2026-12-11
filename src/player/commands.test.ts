import { describe, expect, it } from "vitest";
import { parseCommand } from "./commands.js";

describe("parseCommand", () => {
  it("ignores messages that aren't commands", () => {
    expect(parseCommand("hello")).toBeNull();
    expect(parseCommand("")).toBeNull();
    expect(parseCommand("!")).toBeNull();
    expect(parseCommand("!unknowncommand")).toBeNull(); // may belong to another bot
    for (const key of ["!constructor", "!__proto__"]) expect(parseCommand(key)).toBeNull();
  });

  it("parses !play with a URL or search text", () => {
    expect(parseCommand("!play https://youtu.be/dQw4w9WgXcQ")).toEqual({
      ok: true,
      command: { name: "play", query: "https://youtu.be/dQw4w9WgXcQ" },
    });
    expect(parseCommand("  !PLAY   never gonna  give you up ")).toEqual({
      ok: true,
      command: { name: "play", query: "never gonna  give you up" },
    });
  });

  it("requires a query for !play", () => {
    expect(parseCommand("!play")).toEqual({ ok: false, error: expect.stringContaining("!play") });
  });

  it("parses !playnext and !pn, which need a query", () => {
    expect(parseCommand("!playnext some song")).toEqual({ ok: true, command: { name: "playnext", query: "some song" } });
    expect(parseCommand("!pn x")).toEqual({ ok: true, command: { name: "playnext", query: "x" } });
    expect(parseCommand("!playnext")).toEqual({ ok: false, error: expect.stringContaining("!playnext") });
  });

  it("parses commands without arguments", () => {
    for (const name of ["join", "skip", "stop", "pause", "resume", "np", "queue", "clear", "help"] as const) {
      expect(parseCommand(`!${name}`)).toEqual({ ok: true, command: { name } });
    }
  });

  it("accepts aliases", () => {
    expect(parseCommand("!p song")).toEqual({ ok: true, command: { name: "play", query: "song" } });
    expect(parseCommand("!q")).toEqual({ ok: true, command: { name: "queue" } });
    expect(parseCommand("!vol 5")).toEqual({ ok: true, command: { name: "volume", level: 5 } });
  });

  it("parses !remove <n>", () => {
    expect(parseCommand("!remove 3")).toEqual({ ok: true, command: { name: "remove", position: 3 } });
    for (const bad of ["!remove", "!remove x", "!remove 0", "!remove -1", "!remove 1.5"]) {
      expect(parseCommand(bad)).toMatchObject({ ok: false });
    }
  });

  it("parses !volume with and without a level", () => {
    expect(parseCommand("!volume")).toEqual({ ok: true, command: { name: "volume" } });
    expect(parseCommand("!volume 0")).toEqual({ ok: true, command: { name: "volume", level: 0 } });
    expect(parseCommand("!volume 100")).toEqual({ ok: true, command: { name: "volume", level: 100 } });
    for (const bad of ["!volume 101", "!volume -5", "!volume loud", "!volume 50.5"]) {
      expect(parseCommand(bad)).toMatchObject({ ok: false });
    }
  });
});
