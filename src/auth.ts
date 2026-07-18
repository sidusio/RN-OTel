// Admin authentication for source-map uploads.
//
// Instead of a shared static secret, we verify an asymmetric OIDC/JWT bearer
// token against the issuer's published JWKS (public keys). This means the
// middleware never holds an upload secret — CI proves its identity with a
// short-lived, signed token.
//
// Defaults target GitHub Actions workload identity (OIDC), but any compliant
// issuer works by overriding OIDC_ISSUER / OIDC_JWKS_URI / OIDC_AUDIENCE.

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { config } from "./config";

// GitHub adds these to the token; other issuers simply won't have them.
interface GithubClaims extends JWTPayload {
  repository?: string;
  repository_owner?: string;
}

const jwksUri = config.oidc.jwksUri ?? `${config.oidc.issuer}/.well-known/jwks`;

// createRemoteJWKSet caches keys and refreshes on rotation, so we build it once.
const jwks = createRemoteJWKSet(new URL(jwksUri));

export interface AuthResult {
  ok: boolean;
  subject?: string;
  reason?: string;
}

function allowed(list: readonly string[], value: string | undefined): boolean {
  if (list.length === 0) return true; // empty allowlist == unrestricted
  return value != null && list.includes(value);
}

export interface AllowlistPolicy {
  allowedRepositories: readonly string[];
  allowedOwners: readonly string[];
  allowedSubjects: readonly string[];
}

/**
 * Decide whether a verified token's claims satisfy the allowlist policy. Pure
 * (no I/O) so the authorization rules can be exercised in isolation.
 */
export function checkClaims(claims: GithubClaims, policy: AllowlistPolicy): AuthResult {
  if (!allowed(policy.allowedRepositories, claims.repository)) {
    return { ok: false, reason: `repository not allowed: ${claims.repository ?? "<none>"}` };
  }
  if (!allowed(policy.allowedOwners, claims.repository_owner)) {
    return { ok: false, reason: `owner not allowed: ${claims.repository_owner ?? "<none>"}` };
  }
  if (!allowed(policy.allowedSubjects, claims.sub)) {
    return { ok: false, reason: `subject not allowed: ${claims.sub ?? "<none>"}` };
  }
  return { ok: true, subject: claims.sub };
}

/**
 * Verify an `Authorization: Bearer <jwt>` header for upload access. Checks the
 * signature against the issuer's JWKS, the issuer/audience claims, and any
 * configured repository/owner/subject allowlists.
 */
export async function verifyUploadAuth(authorization: string | null): Promise<AuthResult> {
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return { ok: false, reason: "missing bearer token" };

  let claims: GithubClaims;
  try {
    ({ payload: claims } = await jwtVerify(token, jwks, {
      issuer: config.oidc.issuer,
      audience: config.oidc.audience,
    }));
  } catch (err) {
    return { ok: false, reason: `invalid token: ${(err as Error).message}` };
  }

  return checkClaims(claims, config.oidc);
}
