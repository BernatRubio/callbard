import { describe, expect, it } from "vitest";
import { formatDuration, Queue, type Track } from "./queue.js";

const t = (title: string, durationSec?: number): Track => ({
  title,
  url: `https://youtu.be/${title}`,
  durationSec,
  requestedBy: "@u:hs",
});

describe("Queue", () => {
  it("adds tracks and returns the 1-based position of the first one", () => {
    const q = new Queue();
    expect(q.add([t("a")])).toBe(1);
    expect(q.add([t("b"), t("c")])).toBe(2);
    expect(q.upcoming.map((x) => x.title)).toEqual(["a", "b", "c"]);
  });

  it("next() moves the head into current; undefined when empty", () => {
    const q = new Queue();
    q.add([t("a"), t("b")]);
    expect(q.next()?.title).toBe("a");
    expect(q.current?.title).toBe("a");
    expect(q.upcoming.map((x) => x.title)).toEqual(["b"]);
    q.next();
    expect(q.next()).toBeUndefined();
    expect(q.current).toBeUndefined();
  });

  it("remove(n) drops the upcoming track at a 1-based position", () => {
    const q = new Queue();
    q.add([t("a"), t("b"), t("c")]);
    expect(q.remove(2)?.title).toBe("b");
    expect(q.upcoming.map((x) => x.title)).toEqual(["a", "c"]);
  });

  it("remove(n) returns undefined for out-of-range or non-integer positions", () => {
    const q = new Queue();
    q.add([t("a")]);
    for (const n of [0, -1, 2, 1.5, Number.NaN]) expect(q.remove(n)).toBeUndefined();
    expect(q.upcoming).toHaveLength(1);
  });

  it("clear() empties upcoming tracks but keeps the current one", () => {
    const q = new Queue();
    q.add([t("a"), t("b"), t("c")]);
    q.next();
    expect(q.clear()).toBe(2);
    expect(q.upcoming).toHaveLength(0);
    expect(q.current?.title).toBe("a");
  });

  it("reset() drops everything including current", () => {
    const q = new Queue();
    q.add([t("a"), t("b")]);
    q.next();
    q.reset();
    expect(q.current).toBeUndefined();
    expect(q.upcoming).toHaveLength(0);
  });

  it("formats a numbered listing and truncates long queues", () => {
    const q = new Queue();
    q.add([t("a", 61), t("b"), t("c", 3600), t("d")]);
    expect(q.format(2)).toBe("1. a (1:01)\n2. b\n…and 2 more");
    expect(new Queue().format()).toBe("The queue is empty.");
  });
});

describe("formatDuration", () => {
  it("formats m:ss and h:mm:ss", () => {
    expect(formatDuration(5)).toBe("0:05");
    expect(formatDuration(125)).toBe("2:05");
    expect(formatDuration(3725)).toBe("1:02:05");
  });
});
