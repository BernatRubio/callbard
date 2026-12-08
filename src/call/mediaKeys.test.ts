import { describe, expect, it } from "vitest";
import { MediaKeys, type MediaKeysLog, type MediaKeysPort } from "./mediaKeys.js";

const US = "@bot:example.org:BOTDEVICE";
const ALICE = "@alice:example.org:ALICE";

/** An encrypted LiveKit connection in memory: records the keys it was given and each cryptor's key index. */
class FakeConnection implements MediaKeysPort {
  readonly localIdentity = US;
  readonly keys: string[] = [];
  /** The key index of each of our frame cryptors; empty until our track is published. */
  cryptorIndexes: number[] = [];
  failSetKeyIndex = false;

  setKey(identity: string, index: number) {
    this.keys.push(`${identity} #${index}`);
  }
  ourFrameCryptors() {
    return this.cryptorIndexes.map((_, i) => ({
      setKeyIndex: (index: number) => {
        if (this.failSetKeyIndex) throw new Error("cannot encode field track_sid");
        this.cryptorIndexes[i] = index;
      },
    }));
  }
  publishTrack() {
    this.cryptorIndexes = [0];
  }
}

class FakeLog implements MediaKeysLog {
  readonly lines: string[] = [];
  debug() {}
  warn(_obj: object, msg: string) {
    this.lines.push(`warn: ${msg}`);
  }
  error(_obj: object, msg: string) {
    this.lines.push(`error: ${msg}`);
  }
}

function setup() {
  const connection = new FakeConnection();
  const log = new FakeLog();
  return { connection, log, keys: new MediaKeys(connection, log) };
}

describe("MediaKeys", () => {
  it("sets another member's key without changing which key encrypts our audio", () => {
    const { connection, keys } = setup();
    connection.publishTrack();
    keys.trackPublished();

    keys.setKey(ALICE, 3, new Uint8Array([3]));

    expect(connection.keys).toEqual([`${ALICE} #3`]);
    expect(connection.cryptorIndexes).toEqual([0]);
  });

  it("encrypts our audio with our newest key once our track is published", () => {
    const { connection, keys } = setup();
    keys.setKey(US, 0, new Uint8Array([0]));
    keys.setKey(US, 1, new Uint8Array([1]));
    connection.publishTrack();

    keys.trackPublished();

    expect(connection.keys).toEqual([`${US} #0`, `${US} #1`]);
    expect(connection.cryptorIndexes).toEqual([1]);
  });

  it("switches our audio to our new key as soon as the session rotates it", () => {
    const { connection, keys } = setup();
    connection.publishTrack();
    keys.trackPublished();

    keys.setKey(US, 2, new Uint8Array([2]));

    expect(connection.cryptorIndexes).toEqual([2]);
  });

  it("warns, without throwing, when our audio has no frame cryptor to switch", () => {
    const { log, keys } = setup();
    keys.trackPublished();

    expect(() => keys.setKey(US, 1, new Uint8Array([1]))).not.toThrow();
    expect(log.lines).toEqual([
      "warn: can't switch the audio track to the new media key: no frame cryptor",
      "warn: can't switch the audio track to the new media key: no frame cryptor",
    ]);
  });

  it("logs, without throwing, when switching our key fails", () => {
    const { connection, log, keys } = setup();
    connection.publishTrack();
    connection.failSetKeyIndex = true;
    keys.trackPublished();

    expect(() => keys.setKey(US, 1, new Uint8Array([1]))).not.toThrow();
    expect(log.lines.at(-1)).toBe("error: could not switch the audio track to the new media key");
  });
});
