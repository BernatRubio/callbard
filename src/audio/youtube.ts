import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ResolvedTrack {
  title: string;
  /** Page URL handed to yt-dlp for streaming. */
  url: string;
  durationSec?: number | undefined;
  /** A live stream, which plays until it's skipped. */
  live?: boolean | undefined;
}

/**
 * Args every yt-dlp call shares. YouTube needs a JS runtime for its player challenges; node is always present.
 * Only YouTube's extractors: anyone in a room can send a link, and yt-dlp would otherwise open any address,
 * including ones on the bot's own network.
 */
const COMMON_ARGS = ["--js-runtimes", "node", "--use-extractors", "youtube.*", "--no-warnings", "--ignore-config"];

export function isUrl(query: string): boolean {
  return /^https?:\/\/\S+$/i.test(query.trim());
}

/**
 * Args to turn a URL or search text into track metadata (no download).
 * `--no-playlist` makes a `watch?v=…&list=…` link mean just that video, while a
 * `playlist?list=…` link still expands to every entry. `--flat-playlist` avoids fetching each entry.
 */
export function buildResolveArgs(query: string): string[] {
  const target = isUrl(query) ? query.trim() : `ytsearch1:${query.trim()}`;
  return [...COMMON_ARGS, "--dump-single-json", "--flat-playlist", "--no-playlist", target];
}

/** Args to stream the best audio of one video to stdout. */
export function buildStreamArgs(url: string): string[] {
  return [...COMMON_ARGS, "--quiet", "--no-playlist", "--format", "bestaudio/best", "--output", "-", url];
}

interface YtDlpEntry {
  _type?: string;
  id?: string;
  title?: string;
  url?: string;
  webpage_url?: string;
  duration?: number | null;
  live_status?: string | null;
  ie_key?: string;
  entries?: (YtDlpEntry | null)[];
}

/** Parses `--dump-single-json` output into playable tracks. */
export function parseResolveOutput(json: string): ResolvedTrack[] {
  return entryTracks(JSON.parse(json) as YtDlpEntry);
}

function entryTracks(e: YtDlpEntry | null): ResolvedTrack[] {
  if (!e) return [];
  // A channel is a playlist of playlists, one per tab (videos, live, shorts).
  if (e._type === "playlist") return (e.entries ?? []).flatMap(entryTracks);
  const url = entryUrl(e);
  if (!url) return [];
  // Flat playlists list deleted/private videos with these placeholder titles; they can't be played.
  if (e.title === "[Deleted video]" || e.title === "[Private video]") return [];
  return [
    { title: e.title ?? url, url, durationSec: e.duration ?? undefined, live: e.live_status === "is_live" || undefined },
  ];
}

function entryUrl(e: YtDlpEntry): string | undefined {
  if (e.webpage_url) return e.webpage_url;
  if (e.url && isUrl(e.url)) return e.url;
  if (e.id && (e.ie_key === "Youtube" || e.ie_key === undefined)) return `https://www.youtube.com/watch?v=${e.id}`;
  return undefined;
}

/** Turns a YouTube URL (video or playlist) or search text into tracks. */
export async function resolveTracks(query: string, ytdlpPath: string): Promise<ResolvedTrack[]> {
  try {
    const { stdout } = await execFileAsync(ytdlpPath, buildResolveArgs(query), {
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024, // long playlists produce big JSON
    });
    return parseResolveOutput(stdout);
  } catch (err) {
    throw new Error(`yt-dlp could not resolve "${query}": ${ytdlpErrorMessage(err)}`, { cause: err });
  }
}

/** Explains a failed yt-dlp run: its error line, else a missing binary, else the error itself. */
export function ytdlpErrorMessage(err: unknown): string {
  const { stderr, code } = err as { stderr?: unknown; code?: unknown };
  const line = typeof stderr === "string" ? lastErrorLine(stderr) : "";
  if (line) return line;
  if (code === "ENOENT") return "yt-dlp is not installed or YTDLP_PATH is wrong";
  return err instanceof Error ? err.message : String(err);
}

/** The last "ERROR: …" line of yt-dlp's (or ffmpeg's) stderr without its prefix, else the last line. */
export function lastErrorLine(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const error = lines.findLast((l) => l.startsWith("ERROR:"));
  return (error ?? lines.at(-1) ?? "").replace(/^ERROR:\s*/, "");
}
