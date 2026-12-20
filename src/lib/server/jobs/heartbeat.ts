import { max } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Queryable } from '../db/client.js';
import { workerHeartbeats } from '../db/schema.js';

/** How often a running worker records that it is alive. */
export const HEARTBEAT_MS = 15_000;
/** How long without a heartbeat from any worker before the health check fails: four missed beats. */
export const HEARTBEAT_STALE_MS = 4 * HEARTBEAT_MS;

/** Records that the worker is alive now. */
export async function recordHeartbeat(db: Queryable, logger: Logger, worker: { workerId: string; startedAt: Date }, now: Date): Promise<void> {
  await db
    .insert(workerHeartbeats)
    .values({ workerId: worker.workerId, startedAt: worker.startedAt, beatAt: now })
    .onConflictDoUpdate({ target: workerHeartbeats.workerId, set: { beatAt: now } });
  logger.trace({ workerId: worker.workerId }, 'Heartbeat recorded');
}

/** Why the workers count as down at `now`, or undefined when one recorded a heartbeat recently enough. */
export async function workerProblem(db: Queryable, now: Date): Promise<string | undefined> {
  // An aggregate always answers with one row, holding null when the table is empty.
  const latest = (await db.select({ latest: max(workerHeartbeats.beatAt) }).from(workerHeartbeats))[0]!.latest;
  if (!latest) return 'no worker has ever run';
  const silentMs = now.getTime() - latest.getTime();
  return silentMs > HEARTBEAT_STALE_MS ? `no worker heartbeat for ${Math.round(silentMs / 1000)} seconds` : undefined;
}
