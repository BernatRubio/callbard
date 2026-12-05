import { describe, expect, it } from "vitest";
import { pickLivekitServiceUrl } from "./transport.js";

describe("pickLivekitServiceUrl", () => {
  it("returns the first LiveKit transport with a service URL", () => {
    expect(
      pickLivekitServiceUrl([
        { type: "other" },
        { type: "livekit", livekit_service_url: "https://livekit-jwt.call.matrix.org" },
        { type: "livekit", livekit_service_url: "https://second" },
      ]),
    ).toBe("https://livekit-jwt.call.matrix.org");
  });

  it("accepts the stable m.livekit type", () => {
    expect(pickLivekitServiceUrl([{ type: "m.livekit", livekit_service_url: "https://x" }])).toBe("https://x");
  });

  it("ignores transports without a service URL and non-arrays", () => {
    expect(pickLivekitServiceUrl([{ type: "m.livekit", url: "wss://sfu" }])).toBeUndefined();
    expect(pickLivekitServiceUrl(undefined)).toBeUndefined();
    expect(pickLivekitServiceUrl({ type: "livekit" })).toBeUndefined();
  });
});
