import { checkDatabase } from '#lib/server/db/health.js';
import { webDatabase } from '#lib/server/db/web.js';
import { healthAnswer } from '#lib/server/health.js';
import type { RequestHandler } from './$types';

export const prerender = false;

/**
 * ok when the server and its database answer; 503 with the failure logged when the database does not. A missing
 * worker does not fail it, so the web server deploys and stays up on its own; `/healthz/worker` reports the worker.
 */
export const GET: RequestHandler = async ({ locals }) => {
  const { pool } = webDatabase();
  try {
    await checkDatabase(pool);
  } catch (err) {
    locals.log.error({ err }, 'Health check failed: database did not answer');
    return healthAnswer('database unavailable', 503);
  }
  return healthAnswer('ok', 200);
};
