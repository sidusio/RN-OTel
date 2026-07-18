// Downstream proxy to the existing OpenObserve OTLP ingestion endpoint.

import { config } from "./config";
import type { OtlpPayload } from "./otlp";

// OTLP/HTTP signal -> OpenObserve path suffix.
type Signal = "logs" | "traces";

/**
 * Forward a (symbolicated) OTLP payload to OpenObserve, preserving the signal
 * type. The client's own Authorization header is forwarded through, so the
 * middleware never holds OpenObserve credentials.
 */
export async function forward(
  signal: Signal,
  payload: OtlpPayload,
  clientAuthorization: string | null,
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (clientAuthorization) headers.authorization = clientAuthorization;

  return fetch(`${config.openobserveUrl}/v1/${signal}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
}
