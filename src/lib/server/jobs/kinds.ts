import { dropLostReplies } from '../assistant.js';
import type { Database } from '../db/client.js';
import { sweepRetention } from '../retention.js';
import { dispatchRuns, RUN_JOB, runQuery, type RunnerSettings } from '../runner/runs.js';
import type { Schedule } from './schedules.js';
import type { JobHandler } from './worker.js';

const DAY_SECONDS = 86_400;
/** The job that queues the search runs that are due. */
export const DISPATCH_JOB = 'search-dispatch';

/** The job that gives back the credits of reply ideas whose server stopped while it wrote them. */
const LOST_REPLIES_JOB = 'lost-replies';

/** The work the worker knows how to do, by job kind. */
export function jobHandlers(db: Database, runner: RunnerSettings): Record<string, JobHandler> {
  return {
    retention: async (_payload, { logger, now, signal }) => {
      await sweepRetention(db, logger, now, signal);
    },
    [DISPATCH_JOB]: async (_payload, { logger, now }) => {
      await dispatchRuns(db, logger, runner.keys, now);
    },
    [LOST_REPLIES_JOB]: async (_payload, { logger, now }) => {
      await dropLostReplies(db, logger, now);
    },
    [RUN_JOB]: (payload, context) => runQuery(db, runner, payload, context)
  };
}

/** The work the worker runs on its own, on a fixed interval. */
export const builtInSchedules: readonly Schedule[] = [
  { key: 'retention', kind: 'retention', payload: {}, everySeconds: DAY_SECONDS },
  { key: DISPATCH_JOB, kind: DISPATCH_JOB, payload: {}, everySeconds: 60 },
  { key: LOST_REPLIES_JOB, kind: LOST_REPLIES_JOB, payload: {}, everySeconds: 300 }
];
