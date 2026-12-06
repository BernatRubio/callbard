import { afterEach, describe, expect, it, vi } from "vitest";
import { ELEMENT_CALL_KEY_PROVIDER_OPTIONS, fetchSfuGrant } from "./livekit.js";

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
