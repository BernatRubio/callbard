import type { MatrixClient } from "matrix-js-sdk";
import type { Logger } from "../shared/logger.js";

/** Picks the first LiveKit transport that has a token-service URL (the legacy flow we use). */
export function pickLivekitServiceUrl(transports: unknown): string | undefined {
  if (!Array.isArray(transports)) return undefined;
  const livekit = transports.find(
    (t) => (t?.type === "livekit" || t?.type === "m.livekit") && typeof t.livekit_service_url === "string",
  );
  return livekit?.livekit_service_url;
}

/**
 * Finds the homeserver's LiveKit token service: first through MSC4143's `rtc/transports` endpoint,
 * then through the `org.matrix.msc4143.rtc_foci` key in .well-known.
 */
export async function discoverLivekitServiceUrl(
  client: Pick<MatrixClient, "getRTCTransports" | "getDomain">,
  log: Logger,
): Promise<string> {
  try {
    const url = pickLivekitServiceUrl(await client.getRTCTransports());
    if (url) return url;
  } catch (err) {
    log.debug({ err }, "rtc/transports endpoint unavailable; falling back to .well-known");
  }

  const serverName = client.getDomain()!;
  const res = await fetch(`https://${serverName}/.well-known/matrix/client`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`.well-known lookup failed: ${res.status}`);
  const wellKnown = (await res.json()) as Record<string, unknown>;
  const url = pickLivekitServiceUrl(wellKnown["org.matrix.msc4143.rtc_foci"]);
  if (!url) throw new Error(`${serverName} does not advertise a LiveKit call server (rtc_foci)`);
  return url;
}
