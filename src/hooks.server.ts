import type { Handle, HandleServerError, ServerInit } from '@sveltejs/kit/hooks';
import { randomUUID } from 'node:crypto';
import { building } from '$app/env';
import { loadCoreEnv } from '#lib/server/env.js';
import { reportFor, statusOf } from '#lib/server/errors.js';
import { installProcessHandlers, log } from '#lib/server/log.js';

export const init: ServerInit = async () => {
  installProcessHandlers();
  if (building) return;
  const env = loadCoreEnv();
  log.info({ origin: env.ORIGIN, commit: env.SOURCE_COMMIT, logLevel: env.LOG_LEVEL }, 'Web server starting');
};

export const handle: Handle = async ({ event, resolve }) => {
  const requestId = randomUUID();
  const started = performance.now();
  event.locals.requestId = requestId;
  event.locals.log = log.child({ requestId, method: event.request.method, path: event.url.pathname });
  event.locals.log.debug({ route: event.route.id }, 'Request received');
  const response = await resolve(event);
  response.headers.set('x-request-id', requestId);
  const fields = { status: response.status, ms: Math.round(performance.now() - started) };
  if (response.status >= 500) event.locals.log.error(fields, 'Request failed');
  else event.locals.log.debug(fields, 'Request completed');
  return response;
};

export const handleError: HandleServerError = ({ kind, error, event }) => {
  const requestId = event.locals.requestId ?? randomUUID();
  const logger = event.locals.log ?? log.child({ requestId, method: event.request.method, path: event.url.pathname });
  const report = reportFor(kind, statusOf(kind, error));
  logger[report.level]({ err: error, kind, status: report.status, route: event.route.id }, 'Request error');
  return { message: report.publicMessage, requestId };
};
