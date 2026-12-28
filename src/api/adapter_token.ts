import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { FastifyRequest } from 'fastify';

export type AdapterTokenConfig = { issuer: string; jwksUrl: string; clientId: string };

/** True only for a Keycloak token of the Exchange Adapter's client: signature
 *  (realm JWKS), issuer, expiry and `azp` (else `client_id`). Never throws. */
export type AdapterTokenVerifier = (token: string) => Promise<boolean>;

export function createAdapterTokenVerifier(
  cfg: AdapterTokenConfig,
  // The remote set caches the realm's keys and refetches on an unknown kid.
  key: JWTVerifyGetKey = createRemoteJWKSet(new URL(cfg.jwksUrl)),
): AdapterTokenVerifier {
  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, key, {
        issuer: cfg.issuer,
        algorithms: ['RS256'],
        requiredClaims: ['exp'],
      });
      return (payload.azp ?? payload.client_id) === cfg.clientId;
    } catch {
      return false;
    }
  };
}

/** The bearer token of the request, `undefined` when there is no Authorization
 *  header, '' when it is not a well-formed `Bearer <token>`. */
export function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (header === undefined) return undefined;
  return /^Bearer (\S+)$/i.exec(header)?.[1] ?? '';
}
