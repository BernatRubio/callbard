import { Method, type MatrixClient } from "matrix-js-sdk";
import type { Logger } from "../logger.js";

/** Picks the first LiveKit transport that has a token-service URL (the legacy flow we use). */
export function pickLivekitServiceUrl(transports: unknown): string | undefined {
  if (!Array.isArray(transports)) return undefined;
  for (const t of transports) {
    if (
      t &&
      typeof t === "object" &&
      ((t as { type?: unknown }).type === "livekit" || (t as { type?: unknown }).type === "m.livekit") &&
      typeof (t as { livekit_service_url?: unknown }).livekit_service_url === "string"
    ) {
      return (t as { livekit_service_url: string }).livekit_service_url;
    }
  }
  return undefined;
}

/**
 * Finds the homeserver's LiveKit token service.
 * Tries the MSC4143 endpoint first, then the `org.matrix.msc4143.rtc_foci` key in .well-known.
 */
export async function discoverLivekitServiceUrl(client: MatrixClient, log: Logger): Promise<string> {
  try {
    const res = await client.http.authedRequest<{ rtc_transports?: unknown }>(
      Method.Get,
      "/rtc/transports",
      undefined,
      undefined,
      { prefix: "/_matrix/client/v1", priority: "auto" },
    );
    const url = pickLivekitServiceUrl(res.rtc_transports);
    if (url) return url;
  } catch (err) {
    log.debug({ err }, "rtc/transports endpoint unavailable; falling back to .well-known");
  }

  const serverName = client.getDomain();
  if (!serverName) throw new Error("cannot determine the homeserver's server name");
  const res = await fetch(`https://${serverName}/.well-known/matrix/client`);
  if (!res.ok) throw new Error(`.well-known lookup failed: ${res.status}`);
  const wellKnown = (await res.json()) as Record<string, unknown>;
  const url = pickLivekitServiceUrl(wellKnown["org.matrix.msc4143.rtc_foci"]);
  if (!url) throw new Error(`${serverName} does not advertise a LiveKit call server (rtc_foci)`);
  return url;
}
