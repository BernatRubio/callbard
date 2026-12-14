import { Room, type RoomOptions } from "@livekit/rtc-node";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHANNELS, SAMPLES_PER_CHANNEL } from "../audio/pipeline.js";
import { ELEMENT_CALL_KEY_PROVIDER_OPTIONS, fetchSfuGrant, LivekitPublisher, toAudioFrame } from "./livekit.js";
import * as mediaRelay from "./mediaRelay.js";

const FRAME_SAMPLES = SAMPLES_PER_CHANNEL * CHANNELS;

describe("toAudioFrame", () => {
  // rtc-node hands native code the frame's whole ArrayBuffer and ignores byteOffset.
  it("gives a frame that is a view into a larger buffer its own buffer", () => {
    const pcm = new Int16Array(FRAME_SAMPLES * 2).map((_, i) => i);
    const samples = pcm.subarray(FRAME_SAMPLES);
    const { data } = toAudioFrame(samples);
    expect(data.byteOffset).toBe(0);
    expect(data.buffer.byteLength).toBe(data.byteLength);
    expect(data).toEqual(samples);
  });

  it("doesn't copy a frame that already owns its buffer", () => {
    const samples = new Int16Array(FRAME_SAMPLES).fill(7);
    expect(toAudioFrame(samples).data).toBe(samples);
  });
});

describe("ELEMENT_CALL_KEY_PROVIDER_OPTIONS", () => {
  it("matches Element Call's key provider settings", () => {
    expect(new TextDecoder().decode(ELEMENT_CALL_KEY_PROVIDER_OPTIONS.ratchetSalt)).toBe("LKFrameEncryptionKey");
    expect(ELEMENT_CALL_KEY_PROVIDER_OPTIONS.ratchetWindowSize).toBe(10);
    expect(ELEMENT_CALL_KEY_PROVIDER_OPTIONS.keyRingSize).toBe(256);
    expect(ELEMENT_CALL_KEY_PROVIDER_OPTIONS.keyDerivationFunction).toBe(1); // HKDF
  });
});

describe("fetchSfuGrant", () => {
  afterEach(() => vi.restoreAllMocks());

  it("posts the OpenID token to /sfu/get and returns url + jwt", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ url: "wss://sfu", jwt: "token" }));
    const grant = await fetchSfuGrant("https://jwt.example/", "!room:hs", "DEV", { access_token: "x" });

    expect(grant).toEqual({ url: "wss://sfu", jwt: "token" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://jwt.example/sfu/get");
    expect(JSON.parse(init!.body as string)).toEqual({
      room: "!room:hs",
      openid_token: { access_token: "x" },
      device_id: "DEV",
    });
  });

  it("throws with the server's message on an error status", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 403 }));
    await expect(fetchSfuGrant("https://jwt.example", "!r:hs", "DEV", {})).rejects.toThrow(/403: nope/);
  });

  it("cuts a long error page short, because the message is posted to the room", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("x".repeat(5000), { status: 502 }));
    const err: Error = await fetchSfuGrant("https://jwt.example", "!r:hs", "DEV", {}).then(() => expect.fail(), (e) => e);
    expect(err.message).toMatch(/502: x/);
    expect(err.message.length).toBeLessThan(300);
  });

  it("rejects a response without url or jwt", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ url: "wss://sfu" }));
    await expect(fetchSfuGrant("https://jwt.example", "!r:hs", "DEV", {})).rejects.toThrow(/missing/);
  });
});

describe("LivekitPublisher", () => {
  afterEach(() => vi.restoreAllMocks());

  /** Connects a publisher over a fake relay and a fake rtc-node connection, which fails if `connects` says so. */
  async function connect(sendTwice: boolean, connects: (throughRelay: boolean) => boolean) {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ url: "wss://sfu", jwt: "token" }));
    const relay = { url: "turn:192.0.2.1:1?transport=udp", username: "u", password: "p", close: vi.fn(async () => {}) };
    const startRelay = vi.spyOn(mediaRelay, "startMediaRelay").mockResolvedValue(relay);
    const attempts: boolean[] = [];
    vi.spyOn(Room.prototype, "connect").mockImplementation(async function (this: Room, _url, _token, opts?: RoomOptions) {
      attempts.push(!!opts?.rtcConfig);
      if (!connects(!!opts?.rtcConfig)) throw new Error("timed out");
      Object.assign(this, { localParticipant: { identity: "@bot:hs:DEV" }, e2eeManager: { keyProvider: {} } });
    });
    const onLost = vi.fn();
    const publisher = new LivekitPublisher(sendTwice, pino({ level: "silent" }));
    const target = { serviceUrl: "https://jwt.example", roomId: "!r:hs", deviceId: "DEV", openIdToken: {} as never };
    const connected = publisher.connect(target, onLost);
    await connected.catch(() => {});
    return { publisher, connected, relay, startRelay, attempts, onLost };
  }

  it("connects only through the relay when that works, and closes the relay with the call", async () => {
    const { publisher, connected, relay, attempts } = await connect(true, () => true);
    await connected;
    expect(attempts).toEqual([true]);
    expect(relay.close).not.toHaveBeenCalled();
    await publisher.close();
    expect(relay.close).toHaveBeenCalledOnce();
  });

  it("connects the normal way when it can't connect through the relay", async () => {
    const { connected, relay, attempts } = await connect(true, (throughRelay) => !throughRelay);
    await connected;
    expect(attempts).toEqual([true, false]);
    expect(relay.close).toHaveBeenCalledOnce();
  });

  it("reports the call lost when the relay stops", async () => {
    const { startRelay, onLost } = await connect(true, () => true);
    startRelay.mock.calls[0]![0](new Error("the media relay stopped"));
    expect(onLost).toHaveBeenCalledOnce();
  });

  it("doesn't start the relay when sending twice is off", async () => {
    const { connected, startRelay, attempts } = await connect(false, () => true);
    await connected;
    expect(startRelay).not.toHaveBeenCalled();
    expect(attempts).toEqual([false]);
  });
});
