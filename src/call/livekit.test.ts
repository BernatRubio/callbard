import { afterEach, describe, expect, it, vi } from "vitest";
import { CHANNELS, SAMPLES_PER_CHANNEL } from "../audio/pipeline.js";
import { ELEMENT_CALL_KEY_PROVIDER_OPTIONS, fetchSfuGrant, toAudioFrame } from "./livekit.js";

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

  it("rejects a response without url or jwt", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ url: "wss://sfu" }));
    await expect(fetchSfuGrant("https://jwt.example", "!r:hs", "DEV", {})).rejects.toThrow(/missing/);
  });
});
