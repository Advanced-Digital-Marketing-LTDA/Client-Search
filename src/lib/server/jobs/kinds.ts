import type { Database } from '../db/client.js';
import { sweepRetention } from '../retention.js';
import type { Schedule } from './schedules.js';
import type { JobHandler } from './worker.js';

const DAY_SECONDS = 86_400;

/** The work the worker knows how to do, by job kind. */
export function jobHandlers(db: Database): Record<string, JobHandler> {
  return {
    retention: async (_payload, { logger, now, signal }) => {
      await sweepRetention(db, logger, now, signal);
    }
  };
}

/** The work the worker runs on its own, on a fixed interval. */
export const builtInSchedules: readonly Schedule[] = [{ key: 'retention', kind: 'retention', payload: {}, everySeconds: DAY_SECONDS }];
