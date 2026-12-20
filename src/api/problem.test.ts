import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { sendProblem, toPointer } from './problem.js';

describe('toPointer', () => {
  it('builds a JSON Pointer and escapes ~ and /', () => {
    expect(toPointer(['message', 'intent', 0, 'a/b~c'])).toBe('/message/intent/0/a~1b~0c');
  });

  it('is empty for the whole document', () => {
    expect(toPointer([])).toBe('');
  });
});

describe('sendProblem', () => {
  it('omits errors when there are none and keeps error/message as aliases', async () => {
    const app = Fastify();
    app.get('/x', async (_req, reply) => sendProblem(reply, 409, 'SOME_CONFLICT', 'already there', []));
    const res = await app.inject({ method: 'GET', url: '/x', headers: { 'x-request-id': 'r' } });
    expect(res.statusCode).toBe(409);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.json()).toEqual({
      type: 'https://docs.bluedotseconomy.org/errors/some_conflict',
      title: 'Conflict',
      status: 409,
      detail: 'already there',
      code: 'some_conflict',
      request_id: expect.any(String),
      error: 'SOME_CONFLICT',
      message: 'already there',
    });
    await app.close();
  });
});
