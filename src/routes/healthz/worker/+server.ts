import { webDatabase } from '#lib/server/db/web.js';
import { healthAnswer } from '#lib/server/health.js';
import { workerProblem } from '#lib/server/jobs/heartbeat.js';
import type { RequestHandler } from './$types';

export const prerender = false;

/** ok when a worker recorded a heartbeat recently; 503 with the reason logged when none did or the database does not answer. For an uptime monitor. */
export const GET: RequestHandler = async ({ locals }) => {
  const { db } = webDatabase();
  let problem: string | undefined;
  try {
    problem = await workerProblem(db, new Date());
  } catch (err) {
    locals.log.error({ err }, 'Worker health check failed: database did not answer');
    return healthAnswer('database unavailable', 503);
  }
  if (problem) {
    locals.log.error({ problem }, 'Worker health check failed: no worker is running');
    return healthAnswer('worker unavailable', 503);
  }
  return healthAnswer('ok', 200);
};
