import { dispatchAlerts, type AlertSettings } from '../alerts/dispatch.js';
import { EMAIL_JOB, sendAlert } from '../alerts/email.js';
import { PUSH_JOB, sendPush } from '../alerts/push.js';
import { sendTelegram, TELEGRAM_JOB } from '../alerts/telegram.js';
import { ASSISTANT_TIMEOUT_MS, dropLostReplies } from '../assistant.js';
import { dropLostRefreshes, findTaskPosts, TASK_POSTS_JOB } from '../ordinary.js';
import { expirePlanCredits } from '../billing/credits.js';
import { CUSTOMERS_JOB, settleStrayCustomers } from '../billing/accounts.js';
import { settleOldCheckouts } from '../billing/checkouts.js';
import { END_BILLING_JOB, endBilling } from '../billing/end.js';
import { actOnEvent, STRIPE_EVENT_JOB } from '../billing/events.js';
import { settleLateMonths } from '../billing/invoices.js';
import type { AskStripe } from '../billing/stripe.js';
import { topUpCredits } from '../billing/top-ups.js';
import type { Database } from '../db/client.js';
import { makeReports } from '../reports.js';
import { sweepRetention } from '../retention.js';
import { dispatchRuns, RUN_JOB, runQuery, type RunnerSettings } from '../runner/runs.js';
import type { Schedule } from './schedules.js';
import type { JobHandler } from './worker.js';

const DAY_SECONDS = 86_400;
/** The job that queues the search runs that are due. */
export const DISPATCH_JOB = 'search-dispatch';

/** The job that gives back the credits of reply ideas and searches for ordinary posts whose server stopped meanwhile. */
const LOST_REPLIES_JOB = 'lost-replies';
const LOST_POSTS_JOB = 'lost-post-searches';

/** The job that queues the emails, notifications and Telegram messages of new finds that are due. */
export const ALERTS_JOB = 'alert-dispatch';

/** The jobs that take back the plan credits of months that are over, and that settle the checkouts and the months of plans Stripe sent no word of. */
const EXPIRY_JOB = 'plan-credit-expiry';
const CHECKOUTS_JOB = 'open-checkouts';
const RENEWALS_JOB = 'late-months';
/** The job that buys packs for the workspaces that turned automatic top-up on. */
const TOP_UPS_JOB = 'top-ups';

/** The job that makes the clients' reports of months that are over. */
const REPORTS_JOB = 'client-reports';

/** The work that needs Stripe. A self-hosted server sells nothing, so it has no checkouts to settle and is never sent the rest. */
function billingHandlers(db: Database, stripe: AskStripe | null): Record<string, JobHandler> {
  const ask = () => {
    if (stripe === null) throw new Error('A job needs Stripe, which only the hosted service has: DEPLOYMENT_MODE differs between the web server and the worker');
    return stripe;
  };
  return {
    [CHECKOUTS_JOB]: async (_payload, { logger, now, signal }) => {
      if (stripe === null) logger.debug('No checkouts to settle: this server sells nothing');
      else await settleOldCheckouts(db, stripe, logger, now, signal);
    },
    [RENEWALS_JOB]: async (_payload, { logger, now, signal }) => {
      if (stripe === null) logger.debug('No plans to look up: this server sells nothing');
      else await settleLateMonths(db, stripe, logger, now, signal);
    },
    [TOP_UPS_JOB]: async (_payload, { logger, now, signal }) => {
      if (stripe === null) logger.debug('No credits to top up: this server sells nothing');
      else await topUpCredits({ db, ask: stripe, logger, now }, signal);
    },
    [STRIPE_EVENT_JOB]: async (payload, { logger, now }) => actOnEvent({ db, ask: ask(), logger, now }, payload),
    [CUSTOMERS_JOB]: async (payload, { logger, now, signal }) => settleStrayCustomers(db, ask(), logger, payload, now, signal),
    [END_BILLING_JOB]: async (payload, { logger, signal }) => endBilling(ask(), logger, payload, signal)
  };
}

/** The work the worker knows how to do, by job kind. */
export function jobHandlers(db: Database, runner: RunnerSettings, alerts: AlertSettings, stripe: AskStripe | null): Record<string, JobHandler> {
  return {
    ...billingHandlers(db, stripe),
    [EXPIRY_JOB]: (_payload, { logger, now, signal }) => expirePlanCredits(db, logger, now, signal),
    retention: async (_payload, { logger, now, signal }) => {
      await sweepRetention(db, logger, now, signal);
    },
    [DISPATCH_JOB]: async (_payload, { logger, now }) => {
      await dispatchRuns(db, logger, runner.keys, now);
    },
    [LOST_REPLIES_JOB]: async (_payload, { logger, now }) => {
      await dropLostReplies(db, logger, now);
    },
    [LOST_POSTS_JOB]: async (_payload, { logger, now }) => {
      await dropLostRefreshes(db, logger, now);
    },
    [TASK_POSTS_JOB]: (payload, { logger, signal }) => findTaskPosts({ db, logger, keys: runner.keys, claude: runner.claude, search: runner.endpoints, timeoutMs: ASSISTANT_TIMEOUT_MS, signal, clock: () => new Date() }, payload),
    [RUN_JOB]: (payload, context) => runQuery(db, runner, payload, context),
    [ALERTS_JOB]: async (_payload, { logger, now }) => {
      await dispatchAlerts(db, logger, now);
    },
    [REPORTS_JOB]: async (_payload, { logger, now, signal }) => {
      await makeReports(db, logger, now, signal);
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
  { key: REPORTS_JOB, kind: REPORTS_JOB, payload: {}, everySeconds: 600 },
  { key: LOST_REPLIES_JOB, kind: LOST_REPLIES_JOB, payload: {}, everySeconds: 300 },
  { key: LOST_POSTS_JOB, kind: LOST_POSTS_JOB, payload: {}, everySeconds: 300 },
  { key: EXPIRY_JOB, kind: EXPIRY_JOB, payload: {}, everySeconds: 600 },
  { key: CHECKOUTS_JOB, kind: CHECKOUTS_JOB, payload: {}, everySeconds: 600 },
  { key: RENEWALS_JOB, kind: RENEWALS_JOB, payload: {}, everySeconds: 3_600 },
  { key: TOP_UPS_JOB, kind: TOP_UPS_JOB, payload: {}, everySeconds: 300 }
];
