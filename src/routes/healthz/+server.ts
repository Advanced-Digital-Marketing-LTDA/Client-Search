import { checkDatabase } from '#lib/server/db/health.js';
import { webDatabase } from '#lib/server/db/web.js';
import { workerProblem } from '#lib/server/jobs/heartbeat.js';
import type { RequestHandler } from './$types';

export const prerender = false;

const headers = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };

/** ok when the server, its database and a worker answer; 503 with the failure logged when one does not. */
export const GET: RequestHandler = async ({ locals }) => {
  const { pool, db } = webDatabase();
  try {
    await checkDatabase(pool);
  } catch (err) {
    locals.log.error({ err }, 'Health check failed: database did not answer');
    return new Response('database unavailable\n', { status: 503, headers });
  }
  const problem = await workerProblem(db, new Date());
  if (problem) {
    locals.log.error({ problem }, 'Health check failed: no worker is running');
    return new Response('worker unavailable\n', { status: 503, headers });
  }
  return new Response('ok\n', { headers });
};
