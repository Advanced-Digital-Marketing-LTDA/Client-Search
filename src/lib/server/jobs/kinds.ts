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
import { runInstagramSearch } from '../instagram/runs.js';
import { runOpeningsSearch } from '../openings/runs.js';
import { PATIENCE } from '../search/words.js';
import { CHECK_JOB, dropLostChecks, RETRY_JOB } from '../map/checks.js';
import { retryWebsite, runWebsiteCheck } from '../map/look.js';
import { dropLostMapRuns, INSTAGRAM_JOB, MAP_JOB, OPENINGS_JOB } from '../map/searches.js';
import { runLook } from '../map/look-around.js';
import { runMapSearch } from '../map/sweep.js';
import { dispatchLooks, dropLostLooks, LOOK_JOB } from '../map/watches.js';
import type { DeploymentMode } from '../providers/registry.js';
import { makeReports } from '../reports.js';
import { sweepRetention } from '../retention.js';
import { dispatchRuns, RUN_JOB, runQuery, type RunnerSettings } from '../runner/runs.js';
import type { Schedule } from './schedules.js';
import type { JobHandler } from './worker.js';

const DAY_SECONDS = 86_400;
/** The job that queues the search runs that are due. */
export const DISPATCH_JOB = 'search-dispatch';

/** The jobs that give back the credits of reply ideas, searches for ordinary posts, map searches, checks of websites and looks for new listings whose server stopped meanwhile. */
const LOST_REPLIES_JOB = 'lost-replies';
const LOST_POSTS_JOB = 'lost-post-searches';
const LOST_MAPS_JOB = 'lost-map-searches';
const LOST_CHECKS_JOB = 'lost-website-checks';
const LOST_LOOKS_JOB = 'lost-map-looks';

/** The job that begins the looks for new listings that are due. */
export const LOOKS_JOB = 'map-look-dispatch';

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

/** The work that needs Stripe. */
const billingHandlers = (db: Database, stripe: AskStripe): Record<string, JobHandler> => ({
  [CHECKOUTS_JOB]: async (_payload, { logger, now, signal }) => {
    await settleOldCheckouts(db, stripe, logger, now, signal);
  },
  [RENEWALS_JOB]: async (_payload, { logger, now, signal }) => {
    await settleLateMonths(db, stripe, logger, now, signal);
  },
  [TOP_UPS_JOB]: async (_payload, { logger, now, signal }) => {
    await topUpCredits({ db, ask: stripe, logger, now }, signal);
  },
  [STRIPE_EVENT_JOB]: (payload, { logger, now }) => actOnEvent({ db, ask: stripe, logger, now }, payload),
  [CUSTOMERS_JOB]: (payload, { logger, now, signal }) => settleStrayCustomers(db, stripe, logger, payload, now, signal),
  [END_BILLING_JOB]: (payload, { logger, signal }) => endBilling(stripe, logger, payload, signal)
});

/**
 * What a worker without Stripe's key does with that work. The scheduled jobs look through the database for what is
 * unsettled, so they find it all once the key is there: each run says that it waits. The other jobs get no handler, so
 * they stay queued, logged as unhandled, rather than use up their tries.
 */
function unsettled(mode: DeploymentMode): Record<string, JobHandler> {
  const wait: JobHandler = async (_payload, { job, logger }) => {
    if (mode === 'hosted') logger.warn({ kind: job.kind }, 'Billing waits: this worker has no working STRIPE_SECRET_KEY');
    else logger.debug({ kind: job.kind }, 'No billing to do: a self-hosted server sells nothing');
  };
  return { [CHECKOUTS_JOB]: wait, [RENEWALS_JOB]: wait, [TOP_UPS_JOB]: wait };
}

/** The work the worker knows how to do, by job kind. */
export function jobHandlers(db: Database, runner: RunnerSettings, alerts: AlertSettings, stripe: AskStripe | null): Record<string, JobHandler> {
  return {
    ...(stripe === null ? unsettled(runner.keys.mode) : billingHandlers(db, stripe)),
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
    [LOST_MAPS_JOB]: (_payload, { logger, now, signal }) => dropLostMapRuns({ db, logger, now }, signal),
    [MAP_JOB]: (payload, { logger, signal }) => runMapSearch({ db, logger, keys: runner.keys, endpoint: runner.endpoints.googlemaps, signal, clock: () => new Date() }, payload),
    [INSTAGRAM_JOB]: (payload, { logger, signal }) => runInstagramSearch({ db, logger, keys: runner.keys, endpoint: runner.endpoints.prismcrawl, claude: runner.claude, signal, patience: PATIENCE, clock: () => new Date() }, payload),
    [OPENINGS_JOB]: (payload, { logger, signal }) => runOpeningsSearch({ db, logger, keys: runner.keys, endpoint: runner.endpoints.openings, claude: runner.claude, signal, patience: PATIENCE, clock: () => new Date() }, payload),
    [LOST_CHECKS_JOB]: (_payload, { logger, now, signal }) => dropLostChecks({ db, logger, now }, signal),
    [CHECK_JOB]: (payload, { logger, signal }) => runWebsiteCheck({ db, logger, keys: runner.keys, camera: runner.camera, claude: runner.claude, signal, clock: () => new Date() }, payload),
    [LOST_LOOKS_JOB]: (_payload, { logger, now, signal }) => dropLostLooks({ db, logger, now }, signal),
    [LOOKS_JOB]: (_payload, { logger, now, signal }) => dispatchLooks({ db, logger, keys: runner.keys, clock: () => now }, signal),
    [LOOK_JOB]: (payload, { logger, signal }) => runLook({ db, logger, keys: runner.keys, endpoint: runner.endpoints.googlemaps, signal, clock: () => new Date() }, payload),
    [RETRY_JOB]: (payload, { logger, signal }) => retryWebsite({ db, logger, camera: runner.camera, signal, clock: () => new Date() }, payload),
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
  { key: LOST_MAPS_JOB, kind: LOST_MAPS_JOB, payload: {}, everySeconds: 300 },
  { key: LOST_CHECKS_JOB, kind: LOST_CHECKS_JOB, payload: {}, everySeconds: 300 },
  { key: LOST_LOOKS_JOB, kind: LOST_LOOKS_JOB, payload: {}, everySeconds: 300 },
  { key: LOOKS_JOB, kind: LOOKS_JOB, payload: {}, everySeconds: 300 },
  { key: EXPIRY_JOB, kind: EXPIRY_JOB, payload: {}, everySeconds: 600 },
  { key: CHECKOUTS_JOB, kind: CHECKOUTS_JOB, payload: {}, everySeconds: 600 },
  { key: RENEWALS_JOB, kind: RENEWALS_JOB, payload: {}, everySeconds: 3_600 },
  { key: TOP_UPS_JOB, kind: TOP_UPS_JOB, payload: {}, everySeconds: 300 }
];
