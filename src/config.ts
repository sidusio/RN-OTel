// Runtime configuration from the environment. Bun auto-loads `.env`.

const env = process.env;

function required(name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function list(name: string): string[] {
  return (env[name] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

// Upload allowlists — at least one must be set, otherwise any token the issuer
// signs could upload maps. Fail fast rather than run wide open.
const allowedRepositories = list("OIDC_ALLOWED_REPOSITORIES");
const allowedOwners = list("OIDC_ALLOWED_OWNERS");
const allowedSubjects = list("OIDC_ALLOWED_SUBJECTS");
if (allowedRepositories.length + allowedOwners.length + allowedSubjects.length === 0) {
  throw new Error(
    "Set at least one upload allowlist: OIDC_ALLOWED_REPOSITORIES, OIDC_ALLOWED_OWNERS, or OIDC_ALLOWED_SUBJECTS",
  );
}

// Ingestion has no login, so it only takes telemetry from apps we know.
const allowedApps = list("ALLOWED_APPS");
if (allowedApps.length === 0) {
  throw new Error("Set ALLOWED_APPS to the service.name of each app that may send telemetry");
}

// Source maps live in S3-compatible object storage; the service is stateless.
const bucket = env.S3_BUCKET;

export const config = {
  port: Number(env.PORT ?? 4318),
  allowedApps,
  // Largest telemetry request accepted (bytes).
  maxBodySize: Number(env.MAX_BODY_SIZE ?? 1024 * 1024),
  cacheMax: Number(env.CACHE_MAX ?? 32),
  // How long a parsed map stays cached before it's re-read from storage
  // (seconds). Bounds staleness after a re-upload without any explicit purge.
  cacheTtl: Number(env.CACHE_TTL ?? 300),
  // Lifetime of presigned map-upload URLs handed to CI (seconds).
  uploadUrlTtl: Number(env.UPLOAD_URL_TTL ?? 300),

  storage: {
    s3: {
      bucket,
      prefix: env.S3_PREFIX ?? "maps/",
      region: env.S3_REGION,
      endpoint: env.S3_ENDPOINT,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    },
  },

  // Upload auth: verify an OIDC/JWT against the issuer's JWKS. Defaults target
  // GitHub Actions workload identity.
  oidc: {
    issuer: env.OIDC_ISSUER ?? "https://token.actions.githubusercontent.com",
    jwksUri: env.OIDC_JWKS_URI, // defaults to `${issuer}/.well-known/jwks`
    audience: env.OIDC_AUDIENCE ?? "rn-otel-map-upload",
    allowedRepositories,
    allowedOwners,
    allowedSubjects,
  },

  // Downstream OpenObserve OTLP base URL, e.g. https://oo.example.com/api/default
  openobserveUrl: required("OPENOBSERVE_URL").replace(/\/$/, ""),
  // An organisation ingestion token (o2oi_…): it can write to any stream, but not read.
  openobserveToken: required("OPENOBSERVE_TOKEN"),
} as const;

export type Config = typeof config;
