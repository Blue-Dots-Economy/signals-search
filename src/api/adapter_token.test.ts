import { describe, it, expect, beforeAll } from 'vitest';
import { SignJWT, generateKeyPair } from 'jose';
import { adapterTokens, adapterTokenConfig } from '../../test/support/adapter_token.js';
import { bearerToken, createAdapterTokenVerifier } from './adapter_token.js';
import type { FastifyRequest } from 'fastify';

let t: Awaited<ReturnType<typeof adapterTokens>>;
beforeAll(async () => { t = await adapterTokens(); });

describe('Adapter token verifier', () => {
  it('accepts a token of the Adapter client (azp)', async () => {
    expect(await t.verifier(await t.sign({ azp: 'exchange-adapter' }))).toBe(true);
  });

  it('accepts client_id when azp is absent', async () => {
    expect(await t.verifier(await t.sign({ client_id: 'exchange-adapter' }))).toBe(true);
  });

  it('refuses another client', async () => {
    expect(await t.verifier(await t.sign({ azp: 'aggregator-dpg' }))).toBe(false);
    expect(await t.verifier(await t.sign({}))).toBe(false);
  });

  it('refuses an expired token', async () => {
    const expired = await t.sign({ azp: 'exchange-adapter' }, { expiresAt: Math.floor(Date.now() / 1000) - 60 });
    expect(await t.verifier(expired)).toBe(false);
  });

  it('refuses a token signed by another key', async () => {
    expect(await t.verifier(await t.sign({ azp: 'exchange-adapter' }, { signWith: 'stranger' }))).toBe(false);
  });

  it('refuses another issuer', async () => {
    expect(await t.verifier(await t.sign({ azp: 'exchange-adapter' }, { issuer: 'http://evil/realms/x' }))).toBe(false);
  });

  it('refuses a token with no expiry', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const verify = createAdapterTokenVerifier(adapterTokenConfig, async () => publicKey);
    const noExp = await new SignJWT({ azp: 'exchange-adapter' }).setProtectedHeader({ alg: 'RS256' }).setIssuer(adapterTokenConfig.issuer).sign(privateKey);
    expect(await verify(noExp)).toBe(false);
  });

  it('refuses garbage and an unsigned token', async () => {
    expect(await t.verifier('not-a-jwt')).toBe(false);
    const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ iss: adapterTokenConfig.issuer, azp: 'exchange-adapter', exp: 9999999999 })).toString('base64url')}.`;
    expect(await t.verifier(none)).toBe(false);
  });
});

describe('bearerToken', () => {
  const req = (authorization?: string) => ({ headers: { authorization } }) as unknown as FastifyRequest;
  it('reads a Bearer token, undefined when absent, empty when malformed', () => {
    expect(bearerToken(req('Bearer abc.def'))).toBe('abc.def');
    expect(bearerToken(req())).toBeUndefined();
    expect(bearerToken(req('Basic abc'))).toBe('');
    expect(bearerToken(req('Bearer'))).toBe('');
  });
});
