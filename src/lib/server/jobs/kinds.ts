import { dispatchAlerts, type AlertSettings } from '../alerts/dispatch.js';
import { EMAIL_JOB, sendAlert } from '../alerts/email.js';
import { PUSH_JOB, sendPush } from '../alerts/push.js';
import { sendTelegram, TELEGRAM_JOB } from '../alerts/telegram.js';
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

/** The job that queues the emails, notifications and Telegram messages of new finds that are due. */
export const ALERTS_JOB = 'alert-dispatch';

/** The work the worker knows how to do, by job kind. */
export function jobHandlers(db: Database, runner: RunnerSettings, alerts: AlertSettings): Record<string, JobHandler> {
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
    [RUN_JOB]: (payload, context) => runQuery(db, runner, payload, context),
    [ALERTS_JOB]: async (_payload, { logger, now }) => {
      await dispatchAlerts(db, logger, now);
    },
    [EMAIL_JOB]: (payload, context) => sendAlert(db, alerts, payload, context),
    [PUSH_JOB]: (payload, context) => sendPush(db, alerts.push, payload, context),
    [TELEGRAM_JOB]: (payload, context) => sendTelegram(db, alerts.telegram, alerts.origin, payload, context)
  };
}

/** The work the worker runs on its own, on a fixed interval. */
export const builtInSchedules: readonly Schedule[] = [
  { key: 'retention', kind: 'retention', payload: {}, everySeconds: DAY_SECONDS },
  { key: DISPATCH_JOB, kind: DISPATCH_JOB, payload: {}, everySeconds: 60 },
  { key: ALERTS_JOB, kind: ALERTS_JOB, payload: {}, everySeconds: 60 },
  { key: LOST_REPLIES_JOB, kind: LOST_REPLIES_JOB, payload: {}, everySeconds: 300 }
];
