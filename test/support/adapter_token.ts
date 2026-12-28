import { generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { createAdapterTokenVerifier, type AdapterTokenConfig } from '../../src/api/adapter_token.js';

export const adapterTokenConfig: AdapterTokenConfig = {
  issuer: 'http://keycloak.test/realms/bluedots',
  jwksUrl: 'http://keycloak.test/realms/bluedots/protocol/openid-connect/certs',
  clientId: 'exchange-adapter',
};

type SignOptions = { signWith?: 'realm' | 'stranger'; issuer?: string; expiresAt?: number };

/** A realm key pair stubbed in place of the remote JWKS, so no test touches the network. */
export async function adapterTokens() {
  const realm = await generateKeyPair('RS256');
  const stranger = await generateKeyPair('RS256');
  const verifier = createAdapterTokenVerifier(adapterTokenConfig, async () => realm.publicKey);
  const sign = (claims: JWTPayload = { azp: adapterTokenConfig.clientId }, o: SignOptions = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(o.issuer ?? adapterTokenConfig.issuer)
      .setIssuedAt()
      .setExpirationTime(o.expiresAt ?? Math.floor(Date.now() / 1000) + 300)
      .sign(o.signWith === 'stranger' ? stranger.privateKey : realm.privateKey);
  return { verifier, sign };
}
