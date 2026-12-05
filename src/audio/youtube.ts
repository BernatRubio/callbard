import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ResolvedTrack {
  title: string;
  url: string;
  durationSec?: number | undefined;
}

/** Args every yt-dlp call shares. YouTube needs a JS runtime for its player challenges; node is always present. */
export const YTDLP_COMMON_ARGS = ["--js-runtimes", "node", "--no-warnings", "--ignore-config"];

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
  return [...YTDLP_COMMON_ARGS, "--dump-single-json", "--flat-playlist", "--no-playlist", target];
}

/** Args to stream the best audio of one video to stdout. */
export function buildStreamArgs(url: string): string[] {
  return [...YTDLP_COMMON_ARGS, "--quiet", "--no-playlist", "--format", "bestaudio/best", "--output", "-", url];
}

interface YtDlpEntry {
  _type?: string;
  id?: string;
  title?: string;
  url?: string;
  webpage_url?: string;
  original_url?: string;
  duration?: number | null;
  ie_key?: string;
  entries?: (YtDlpEntry | null)[];
}

/** Parses `--dump-single-json` output into playable tracks. */
export function parseResolveOutput(json: string): ResolvedTrack[] {
  const info = JSON.parse(json) as YtDlpEntry;
  const entries = info._type === "playlist" ? (info.entries ?? []) : [info];
  return entries.flatMap((e) => {
    if (!e) return [];
    const url = entryUrl(e);
    if (!url) return [];
    // Flat playlists list deleted/private videos with these placeholder titles; they can't be played.
    if (e.title === "[Deleted video]" || e.title === "[Private video]") return [];
    return [{ title: e.title ?? url, url, durationSec: e.duration ?? undefined }];
  });
}

function entryUrl(e: YtDlpEntry): string | undefined {
  if (e.webpage_url) return e.webpage_url;
  if (e.url && isUrl(e.url)) return e.url;
  if (e.id && (e.ie_key === "Youtube" || e.ie_key === undefined)) return `https://www.youtube.com/watch?v=${e.id}`;
  return undefined;
}

export class TrackResolver {
  constructor(
    private readonly ytdlpPath: string,
    private readonly timeoutMs = 60_000,
  ) {}

  async resolve(query: string): Promise<ResolvedTrack[]> {
    try {
      const { stdout } = await execFileAsync(this.ytdlpPath, buildResolveArgs(query), {
        timeout: this.timeoutMs,
        maxBuffer: 64 * 1024 * 1024, // long playlists produce big JSON
      });
      return parseResolveOutput(stdout);
    } catch (err) {
      throw new Error(`yt-dlp could not resolve "${query}": ${ytdlpErrorMessage(err)}`, { cause: err });
    }
  }
}

/** Extracts yt-dlp's "ERROR: …" line from a failed exec, falling back to the error message. */
export function ytdlpErrorMessage(err: unknown): string {
  const stderr = (err as { stderr?: unknown }).stderr;
  if (typeof stderr === "string") {
    const line = stderr
      .split("\n")
      .reverse()
      .find((l) => l.startsWith("ERROR:"));
    if (line) return line.replace(/^ERROR:\s*/, "");
  }
  if ((err as { code?: unknown }).code === "ENOENT") return "yt-dlp is not installed or YTDLP_PATH is wrong";
  return err instanceof Error ? err.message : String(err);
}
