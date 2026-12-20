import { describe, it, expect } from 'vitest';
import { buildServer } from './server.js';

describe('buildServer', () => {
  it('serves GET /health', async () => {
    const app = buildServer({ deps: {} as any });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    await app.close();
  });

  it('echoes an inbound x-request-id back on the response', async () => {
    const app = buildServer({ deps: {} as any });
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-request-id': 'trace-abc-123' },
    });
    expect(res.headers['x-request-id']).toBe('trace-abc-123');
    await app.close();
  });

  it('generates a correlation id when none is supplied', async () => {
    const app = buildServer({ deps: {} as any });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['x-request-id']).toMatch(/^req-/);
    await app.close();
  });

  it('GET /ready returns 200 when Postgres + Redis are reachable', async () => {
    const deps = {
      sql: () => Promise.resolve([{ ok: 1 }]),
      redis: { ping: async () => 'PONG' },
    } as any;
    const app = buildServer({ deps });
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready' });
    await app.close();
  });

  it('GET /ready returns 503 and names the failing dependency', async () => {
    const deps = {
      sql: () => Promise.reject(new Error('pg down')),
      redis: { ping: async () => 'PONG' },
    } as any;
    const app = buildServer({ deps });
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      status: 'not_ready',
      checks: { postgres: 'error', redis: 'ok' },
    });
    await app.close();
  });

  it('GET /health/live answers the standard health body', async () => {
    const app = buildServer({ deps: {} as any });
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', checks: {} });
    await app.close();
  });

  it('GET /health/ready reports each dependency', async () => {
    const deps = {
      sql: () => Promise.resolve([{ ok: 1 }]),
      redis: { ping: async () => 'PONG' },
    } as any;
    const app = buildServer({ deps });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', checks: { postgres: 'ok', redis: 'ok' } });
    await app.close();
  });

  it('GET /health/ready answers 503 down when a dependency is down', async () => {
    const deps = {
      sql: () => Promise.resolve([{ ok: 1 }]),
      redis: { ping: () => Promise.reject(new Error('redis down')) },
    } as any;
    const app = buildServer({ deps });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'down', checks: { postgres: 'ok', redis: 'down' } });
    await app.close();
  });

  it('answers an unknown route with a problem+json 404', async () => {
    const app = buildServer({ deps: {} as any });
    const res = await app.inject({
      method: 'GET',
      url: '/nope?x=1',
      headers: { 'x-request-id': 'rid-1' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.json()).toEqual({
      type: 'https://docs.bluedotseconomy.org/errors/not_found',
      title: 'Not Found',
      status: 404,
      detail: 'Route GET /nope not found',
      code: 'not_found',
      request_id: 'rid-1',
      error: 'NOT_FOUND',
      message: 'Route GET /nope not found',
    });
    await app.close();
  });

  it('answers a body validation failure with field pointers', async () => {
    const app = buildServer({ deps: {} as any });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/relevance',
      headers: { 'x-api-key': 'k' },
      payload: { source: { network: 'n' } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    const body = res.json();
    expect(body).toMatchObject({ code: 'validation_error', error: 'VALIDATION_ERROR', status: 400 });
    expect(body.errors.length).toBeGreaterThan(0);
    expect(body.errors[0].pointer).toMatch(/^\//);
    await app.close();
  });

  it('logs the trace id of a well-formed traceparent and ignores a malformed one', async () => {
    const lines: string[] = [];
    const app = buildServer({ deps: {} as any });
    app.addHook('onResponse', async (req) => {
      lines.push(JSON.stringify((req.log as any).bindings()));
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    await app.inject({
      method: 'GET',
      url: '/health/live',
      headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
    });
    await app.inject({ method: 'GET', url: '/health/live', headers: { traceparent: 'garbage' } });
    expect(lines[0]).toContain(`"trace_id":"${traceId}"`);
    expect(lines[1]).not.toContain('trace_id');
    await app.close();
  });

  it('answers a crash with a problem+json 500 that hides the error message', async () => {
    const app = buildServer({ deps: {} as any });
    app.get('/boom', async () => {
      throw new Error('secret detail');
    });
    const res = await app.inject({ method: 'GET', url: '/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ code: 'internal_error', detail: 'Internal Server Error', status: 500 });
    expect(res.body).not.toContain('secret detail');
    await app.close();
  });

  it('keeps the status of a framework error such as an unsupported content type', async () => {
    const app = buildServer({ deps: {} as any });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/relevance',
      headers: { 'content-type': 'text/csv' },
      payload: 'a,b',
    });
    expect(res.statusCode).toBe(415);
    expect(res.json()).toMatchObject({ status: 415, code: 'fst_err_ctp_invalid_media_type' });
    await app.close();
  });
});
