import { describe, expect, it } from "vitest";
import {
  buildResolveArgs,
  buildStreamArgs,
  isUrl,
  lastErrorLine,
  parseResolveOutput,
  ytdlpErrorMessage,
} from "./youtube.js";

describe("buildResolveArgs", () => {
  it("passes URLs through and turns text into a single-result search", () => {
    expect(buildResolveArgs(" https://youtu.be/abc ").at(-1)).toBe("https://youtu.be/abc");
    expect(buildResolveArgs("never gonna give you up").at(-1)).toBe("ytsearch1:never gonna give you up");
  });

  it("resolves metadata only, with flat playlists and a JS runtime", () => {
    const args = buildResolveArgs("x");
    expect(args).toEqual(expect.arrayContaining(["--dump-single-json", "--flat-playlist", "--no-playlist"]));
    expect(args.join(" ")).toContain("--js-runtimes node");
  });
});

describe("yt-dlp's arguments", () => {
  it("limit it to YouTube, so a link can't make the bot open any other address", () => {
    for (const args of [buildResolveArgs("http://192.168.1.1/"), buildStreamArgs("http://192.168.1.1/")]) {
      expect(args.join(" ")).toContain("--use-extractors youtube.*");
    }
  });
});

describe("buildStreamArgs", () => {
  it("streams best audio to stdout", () => {
    const args = buildStreamArgs("https://www.youtube.com/watch?v=abc");
    expect(args.join(" ")).toContain("--format bestaudio/best --output -");
    expect(args.at(-1)).toBe("https://www.youtube.com/watch?v=abc");
  });
});

describe("isUrl", () => {
  it("detects http(s) URLs only", () => {
    expect(isUrl("https://www.youtube.com/watch?v=abc")).toBe(true);
    expect(isUrl("http://youtu.be/abc")).toBe(true);
    expect(isUrl("youtube.com/watch?v=abc")).toBe(false);
    expect(isUrl("some song https://x")).toBe(false);
  });
});

describe("parseResolveOutput", () => {
  it("parses a single video", () => {
    const json = JSON.stringify({
      id: "dQw4w9WgXcQ",
      title: "Never Gonna Give You Up",
      duration: 213,
      webpage_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    });
    expect(parseResolveOutput(json)).toEqual([
      { title: "Never Gonna Give You Up", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", durationSec: 213 },
    ]);
  });

  it("parses a flat search result / playlist and skips unplayable entries", () => {
    const json = JSON.stringify({
      _type: "playlist",
      title: "My playlist",
      entries: [
        { _type: "url", ie_key: "Youtube", id: "a1", url: "https://www.youtube.com/watch?v=a1", title: "One", duration: 60 },
        { _type: "url", ie_key: "Youtube", id: "b2", title: "Two", duration: null },
        { _type: "url", ie_key: "Youtube", id: "c3", url: "https://www.youtube.com/watch?v=c3", title: "[Deleted video]" },
        null,
        { _type: "url", ie_key: "Youtube", id: "d4", title: "Radio", duration: null, live_status: "is_live" },
        { _type: "url", ie_key: "Youtube", id: "e5", title: "Concert", duration: 90, live_status: "was_live" },
      ],
    });
    expect(parseResolveOutput(json)).toEqual([
      { title: "One", url: "https://www.youtube.com/watch?v=a1", durationSec: 60 },
      { title: "Two", url: "https://www.youtube.com/watch?v=b2", durationSec: undefined },
      { title: "Radio", url: "https://www.youtube.com/watch?v=d4", durationSec: undefined, live: true },
      { title: "Concert", url: "https://www.youtube.com/watch?v=e5", durationSec: 90 },
    ]);
  });

  it("lists the songs of every tab of a channel", () => {
    const video = (id: string) => ({ _type: "url", ie_key: "Youtube", id, title: id });
    const tab = (name: string, ...ids: string[]) => ({
      _type: "playlist",
      title: name,
      webpage_url: `https://www.youtube.com/@x/${name}`,
      entries: ids.map(video),
    });
    const json = JSON.stringify({ _type: "playlist", title: "x", entries: [tab("videos", "a1", "b2"), tab("shorts", "c3")] });
    expect(parseResolveOutput(json).map((t) => t.url)).toEqual([
      "https://www.youtube.com/watch?v=a1",
      "https://www.youtube.com/watch?v=b2",
      "https://www.youtube.com/watch?v=c3",
    ]);
  });

  it("returns nothing for an empty search", () => {
    expect(parseResolveOutput(JSON.stringify({ _type: "playlist", entries: [] }))).toEqual([]);
  });
});

describe("ytdlpErrorMessage", () => {
  it("prefers the last ERROR line from stderr", () => {
    const err = Object.assign(new Error("Command failed"), {
      stderr: "WARNING: x\nERROR: [youtube] abc: Video unavailable\n",
    });
    expect(ytdlpErrorMessage(err)).toBe("[youtube] abc: Video unavailable");
  });

  it("explains a missing binary", () => {
    expect(ytdlpErrorMessage(Object.assign(new Error("spawn yt-dlp ENOENT"), { code: "ENOENT" }))).toMatch(/not installed/);
  });
});

describe("lastErrorLine", () => {
  it("prefers ERROR lines, else the last line", () => {
    expect(lastErrorLine("a\nERROR: boom\nb\n")).toBe("boom");
    expect(lastErrorLine("x\npipe:0: Invalid data\n")).toBe("pipe:0: Invalid data");
    expect(lastErrorLine("")).toBe("");
  });
});
