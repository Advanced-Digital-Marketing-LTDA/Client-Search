import type { Logger } from 'pino';
import { z } from 'zod';
import { callProvider } from '../search/http.js';

/** How long one request to Coolify may take. Creating or cloning a resource makes it work on its server first. */
const REQUEST_TIMEOUT_MS = 60_000;

/** Where Coolify answers, and a token of the team that owns the app. */
export interface CoolifyAccess {
  url: string;
  token: string;
}

/** Makes one request to Coolify's API and returns the parts of its answer that `answer` names. */
export type AskCoolify = <Answer extends z.ZodType>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, answer: Answer, body?: object) => Promise<z.infer<Answer>>;

/** Coolify's API (https://coolify.io/docs/api-reference), called with `access`. A refusal is logged with what Coolify said, and an answer that does not fit names the fields, never their values. */
export function coolifyAt(access: CoolifyAccess, logger: Logger, signal: AbortSignal): AskCoolify {
  const headers = { authorization: `Bearer ${access.token}`, accept: 'application/json', 'content-type': 'application/json' };
  return async (method, path, answer, body) => {
    const request = { url: new URL(`/api/v1${path}`, access.url), method, headers, body: body === undefined ? null : JSON.stringify(body) };
    const name = `Coolify (${method} ${path})`;
    const answered = answer.safeParse(await callProvider(logger, request, { name, signal, timeoutMs: REQUEST_TIMEOUT_MS, kind: 'Coolify', secretAnswers: true }));
    if (answered.success) return answered.data;
    const misfits = answered.error.issues.map(({ path: field, code }) => `${field.join('.')}: ${code}`);
    throw new Error(`${name} answered with what does not fit: ${misfits.join('; ')}`);
  };
}
