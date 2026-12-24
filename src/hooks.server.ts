import { sequence, type ServerInit } from '@sveltejs/kit/hooks';
import { building } from '$app/env';
import { appServices, configureApp } from '#lib/server/app.js';
import { createAuthHandle } from '#lib/server/auth/guard.js';
import { createFreeHandle } from '#lib/server/billing/free.js';
import { closeWebDatabase, connectWebDatabase, webDatabase } from '#lib/server/db/web.js';
import { loadWebEnv } from '#lib/server/env.js';
import { installProcessHandlers, log } from '#lib/server/log.js';
import { createHandle, createHandleError } from '#lib/server/request-hooks.js';

export const init: ServerInit = async () => {
  installProcessHandlers({ logger: log });
  if (building) return;
  const env = loadWebEnv();
  log.info({ origin: env.ORIGIN, commit: env.SOURCE_COMMIT, logLevel: env.LOG_LEVEL }, 'Web server starting');
  await connectWebDatabase(env.DATABASE_URL, log);
  configureApp(env, log);
  // The Node adapter emits this after SIGTERM, once the last request is answered. A failure to close ends the process with an error, through the handlers above.
  process.once('sveltekit:shutdown', () => void closeWebDatabase(log));
};

export const handle = sequence(
  createHandle(log),
  createAuthHandle(() => webDatabase().db, () => appServices().adminEmails),
  createFreeHandle(() => webDatabase().db, () => appServices().freeEmails)
);
export const handleError = createHandleError(log);
