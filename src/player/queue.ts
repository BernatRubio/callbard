import type { ResolvedTrack } from "../audio/youtube.js";

export interface Track extends ResolvedTrack {
  /** Matrix user ID of whoever queued it. */
  requestedBy: string;
}

export function formatDuration(totalSec: number): string {
  const s = Math.floor(totalSec % 60);
  const m = Math.floor((totalSec / 60) % 60);
  const h = Math.floor(totalSec / 3600);
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

export function describeTrack(track: Track): string {
  if (track.live) return `${track.title} (live)`;
  return track.durationSec ? `${track.title} (${formatDuration(track.durationSec)})` : track.title;
}

/** The current track plus upcoming tracks. Positions shown to users are 1-based, 1 = next. */
export class Queue {
  private items: Track[] = [];
  private _current: Track | undefined;

  get current(): Track | undefined {
    return this._current;
  }

  get upcoming(): readonly Track[] {
    return this.items;
  }

  /** Adds tracks at the end, or with `next` at the front; returns the position of the first one. */
  add(tracks: readonly Track[], { next = false } = {}): number {
    if (next) {
      this.items.unshift(...tracks);
      return 1;
    }
    const position = this.items.length + 1;
    this.items.push(...tracks);
    return position;
  }

  /** Advances to the next track (or to nothing). */
  next(): Track | undefined {
    this._current = this.items.shift();
    return this._current;
  }

  remove(position: number): Track | undefined {
    if (!Number.isInteger(position) || position < 1 || position > this.items.length) return undefined;
    return this.items.splice(position - 1, 1)[0];
  }

  /** Removes upcoming tracks, keeps the current one. Returns how many were removed. */
  clear(): number {
    const n = this.items.length;
    this.items = [];
    return n;
  }

  reset(): void {
    this.items = [];
    this._current = undefined;
  }

  format(limit = 15): string {
    if (this.items.length === 0) return "The queue is empty.";
    const lines = this.items.slice(0, limit).map((track, i) => `${i + 1}. ${describeTrack(track)}`);
    if (this.items.length > limit) lines.push(`…and ${this.items.length - limit} more`);
    return lines.join("\n");
  }
}
