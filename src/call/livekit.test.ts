import { describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { ELEMENT_CALL_KEY_PROVIDER_OPTIONS, fetchSfuGrant, MediaKeyRing } from "./livekit.js";

const log = pino({ level: "silent" });

describe("MediaKeyRing", () => {
  it("buffers keys until a provider is attached, then applies them in order", () => {
    const ring = new MediaKeyRing(log);
    const k1 = new Uint8Array([1]);
    const k2 = new Uint8Array([2]);
    ring.setKey("@a:hs:DEV", 0, k1);
    ring.setKey("@b:hs:DEV", 3, k2);

    const setKey = vi.fn();
    ring.attach({ setKey });
    expect(setKey.mock.calls).toEqual([
      ["@a:hs:DEV", 0, k1],
      ["@b:hs:DEV", 3, k2],
    ]);
  });

  it("applies keys immediately once attached and buffers again after detach", () => {
    const ring = new MediaKeyRing(log);
    const setKey = vi.fn();
    ring.attach({ setKey });
    ring.setKey("@a:hs:DEV", 1, new Uint8Array([9]));
    expect(setKey).toHaveBeenCalledTimes(1);

    ring.detach();
    ring.setKey("@a:hs:DEV", 2, new Uint8Array([8]));
    expect(setKey).toHaveBeenCalledTimes(1);
  });

  it("does not replay already-applied keys on re-attach", () => {
    const ring = new MediaKeyRing(log);
    ring.setKey("@a:hs:DEV", 0, new Uint8Array([1]));
    ring.attach({ setKey: vi.fn() });
    const second = vi.fn();
    ring.attach({ setKey: second });
    expect(second).not.toHaveBeenCalled();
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
  it("posts the OpenID token to /sfu/get and returns url + jwt", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ url: "wss://sfu", jwt: "token" }));
    const grant = await fetchSfuGrant("https://jwt.example/", "!room:hs", "DEV", { access_token: "x" }, fetchImpl);

    expect(grant).toEqual({ url: "wss://sfu", jwt: "token" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://jwt.example/sfu/get");
    expect(JSON.parse(init.body as string)).toEqual({
      room: "!room:hs",
      openid_token: { access_token: "x" },
      device_id: "DEV",
    });
  });

  it("throws with the server's message on an error status", async () => {
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 403 }));
    await expect(fetchSfuGrant("https://jwt.example", "!r:hs", "DEV", {}, fetchImpl)).rejects.toThrow(/403: nope/);
  });

  it("rejects a response without url or jwt", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ url: "wss://sfu" }));
    await expect(fetchSfuGrant("https://jwt.example", "!r:hs", "DEV", {}, fetchImpl)).rejects.toThrow(/missing/);
  });
});
