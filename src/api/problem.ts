import { STATUS_CODES } from 'node:http';
import type { FastifyReply } from 'fastify';
import {
  PROBLEM_CONTENT_TYPE,
  PROBLEM_TYPE_BASE,
  type Problem,
  type ProblemFieldError,
} from './schemas.js';

/** JSON Pointer (RFC 6901) for a path of keys and array indices. */
export function toPointer(path: ReadonlyArray<PropertyKey>): string {
  return path.map((p) => `/${String(p).replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}

/**
 * Sends an error as RFC 9457 problem details. Every error response goes
 * through here so the body and content type are the same on every route.
 * `error` is the upper-case code existing callers branch on; `code` is its
 * snake_case form.
 */
export function sendProblem(
  reply: FastifyReply,
  status: number,
  error: string,
  message: string,
  errors?: ProblemFieldError[],
): FastifyReply {
  const code = error.toLowerCase();
  const body: Problem = {
    type: `${PROBLEM_TYPE_BASE}${code}`,
    title: STATUS_CODES[status] ?? 'Error',
    status,
    detail: message,
    code,
    request_id: reply.request.id,
    error,
    message,
    ...(errors && errors.length > 0 ? { errors } : {}),
  };
  return reply.code(status).type(PROBLEM_CONTENT_TYPE).send(body);
}
