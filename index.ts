// RN-OTel Symbolication Middleware — Bun entry point.
//
// Exposes two responsibilities on one port:
//   * POST /api/upload-url  — authenticated; hands CI a presigned URL to PUT a
//     source map straight to object storage (large bodies never hit us).
//   * POST /v1/{logs,traces} — public OTLP ingestion, symbolicated then
//     forwarded to OpenObserve.

import { config } from "./src/config";
import { verifyUploadAuth } from "./src/auth";
import { storage } from "./src/storage";
import { allowedApp, stampArrival, symbolicatePayload, type OtlpPayload } from "./src/otlp";
import { forward } from "./src/forward";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// --- CI/CD source-map upload (presigned) ------------------------------------

async function handleUploadUrl(req: Request): Promise<Response> {
  const auth = await verifyUploadAuth(req.headers.get("authorization"));
  if (!auth.ok) {
    return json({ error: "unauthorized", reason: auth.reason }, 401);
  }

  const app = req.headers.get("x-app-name");
  const bundleId = req.headers.get("x-bundle-id");
  const platform = req.headers.get("x-app-platform");
  if (!app || !bundleId || !platform) {
    return json(
      { error: "x-app-name, x-bundle-id and x-app-platform headers are required" },
      400,
    );
  }
  if (platform !== "ios" && platform !== "android") {
    return json({ error: "x-app-platform must be 'ios' or 'android'" }, 400);
  }

  const upload = storage.presignUpload(app, platform, bundleId, config.uploadUrlTtl);

  // No cache purge here — uploads land in object storage without notifying us,
  // so freshness is bounded by the cache TTL instead.
  return json(upload, 200);
}

// --- OTLP ingestion ---------------------------------------------------------

async function handleIngest(req: Request, signal: "logs" | "traces"): Promise<Response> {
  let payload: OtlpPayload;
  let app: string | undefined;
  try {
    payload = (await req.json()) as OtlpPayload;
    app = allowedApp(payload, config.allowedApps);
    stampArrival(payload);
  } catch {
    return json({ error: "body is not OTLP/JSON" }, 400);
  }
  if (!app) {
    return json({ error: "service.name is not an allowed app" }, 403);
  }

  let symbolicated = 0;
  try {
    symbolicated = await symbolicatePayload(payload);
  } catch (err) {
    // Never drop telemetry because symbolication failed — forward as-is.
    console.error("symbolication error:", err);
  }

  const resp = await forward(signal, app, payload);
  if (!resp.ok) {
    console.error(`openobserve ${signal} responded ${resp.status}: ${await resp.text()}`);
  }
  return json({ ok: resp.ok, symbolicated }, resp.ok ? 202 : 502);
}

// --- Server -----------------------------------------------------------------

const server = Bun.serve({
  port: config.port,
  maxRequestBodySize: config.maxBodySize,
  routes: {
    "/health": () => json({ ok: true }),
    "/api/upload-url": { POST: handleUploadUrl },
    "/v1/logs": { POST: (req) => handleIngest(req, "logs") },
    "/v1/traces": { POST: (req) => handleIngest(req, "traces") },
  },
  fetch: () => json({ error: "not found" }, 404),
});

console.log(`rn-otel middleware listening on :${server.port}`);
