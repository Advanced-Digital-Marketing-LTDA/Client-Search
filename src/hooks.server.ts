import type { ServerInit } from '@sveltejs/kit/hooks';
import { building } from '$app/env';
import { loadCoreEnv } from '#lib/server/env.js';
import { installProcessHandlers, log } from '#lib/server/log.js';
import { createHandle, createHandleError } from '#lib/server/request-hooks.js';

export const init: ServerInit = async () => {
  installProcessHandlers({ logger: log });
  if (building) return;
  const env = loadCoreEnv();
  log.info({ origin: env.ORIGIN, commit: env.SOURCE_COMMIT, logLevel: env.LOG_LEVEL }, 'Web server starting');
};

export const handle = createHandle(log);
export const handleError = createHandleError(log);
