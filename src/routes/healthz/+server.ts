import { checkDatabase } from '#lib/server/db/health.js';
import { webDatabase } from '#lib/server/db/web.js';
import type { RequestHandler } from './$types';

export const prerender = false;

const headers = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };

/** ok when the server and its database answer; 503 with the failure logged when the database does not. */
export const GET: RequestHandler = async ({ locals }) => {
  const { pool } = webDatabase();
  try {
    await checkDatabase(pool);
  } catch (err) {
    locals.log.error({ err }, 'Health check failed: database did not answer');
    return new Response('database unavailable\n', { status: 503, headers });
  }
  return new Response('ok\n', { headers });
};
