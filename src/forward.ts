// Downstream proxy to the existing OpenObserve OTLP ingestion endpoint.

import { config } from "./config";
import type { OtlpPayload } from "./otlp";

// OTLP/HTTP signal -> OpenObserve path suffix.
type Signal = "logs" | "traces";

// OpenObserve identifies an ingestion token by the password alone; the user is only a label.
const authorization = `Basic ${btoa(`rn-otel:${config.openobserveToken}`)}`;

/**
 * Forward a (symbolicated) OTLP payload to OpenObserve, preserving the signal
 * type. Each app gets its own stream: `default` holds so many fields that OpenObserve packs new
 * ones into one text field. Uses our own token, so apps don't have to ship one that can be extracted.
 */
export async function forward(
  signal: Signal,
  app: string,
  payload: OtlpPayload,
): Promise<Response> {
  return fetch(`${config.openobserveUrl}/v1/${signal}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization, "stream-name": app },
    body: JSON.stringify(payload),
  });
}
