import { openOutlet, PUBLIC_WEB } from '#lib/server/browser/outlet.js';
import { serveUntil, socketsIn } from '#lib/server/browser/sockets.js';
import { CLAUDE_ENDPOINT } from '#lib/server/ai/claude.js';
import { runCommand } from '#lib/server/cli.js';
import { pushKeys } from '#lib/server/alerts/push.js';
import { TELEGRAM_API } from '#lib/server/alerts/telegram-bot.js';
import { STRIPE_API, stripeAt } from '#lib/server/billing/stripe.js';
import { loadWorkerEnv, senderAddress } from '#lib/server/env.js';
import { builtInSchedules, jobHandlers } from '#lib/server/jobs/kinds.js';
import { runWorkerProcess } from '#lib/server/jobs/process.js';
import { createLogger, installProcessHandlers } from '#lib/server/log.js';
import { createMailer } from '#lib/server/mail/mailer.js';
import { keySettingsOf } from '#lib/server/providers/keys.js';
import { listenToBluesky, LIVE_SETTINGS } from '#lib/server/runner/live.js';
import { SEARCH_ENDPOINTS } from '#lib/server/search/adapter.js';
import { logProblems, saveWorkerSettings } from '#lib/server/settings.js';
import { SOURCE_ENDPOINTS } from '#lib/server/sources/source.js';

const logger = createLogger('worker');
installProcessHandlers({ logger });
const stop = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    logger.info({ signal }, 'Stop requested; the worker stops once its current job is finished');
    stop.abort();
  });
}
await runCommand(logger, 'worker', () => {
  const env = loadWorkerEnv();
  logProblems(logger, env.optional);
  const sockets = socketsIn(env.BROWSER_SOCKETS);
  const runner = { keys: keySettingsOf(env, logger), endpoints: SEARCH_ENDPOINTS, sources: SOURCE_ENDPOINTS, claude: CLAUDE_ENDPOINT, camera: sockets.camera };
  const live = { ...LIVE_SETTINGS, endpoint: SOURCE_ENDPOINTS.jetstream, keys: runner.keys, claude: runner.claude };
  const alerts = { mailer: createMailer(env.SMTP_URL, env.EMAIL_FROM, logger), origin: env.ORIGIN, push: { ...pushKeys(env.PUSH_PRIVATE_KEY), contact: `mailto:${senderAddress(env.EMAIL_FROM)}` }, telegram: { endpoint: TELEGRAM_API, keys: runner.keys } };
  const stripe = env.STRIPE_SECRET_KEY === undefined ? null : stripeAt(STRIPE_API, env.STRIPE_SECRET_KEY);
  const clock = () => new Date();
  return runWorkerProcess(
    env,
    logger,
    stop.signal,
    { prepare: db => saveWorkerSettings(db, logger, { mode: env.DEPLOYMENT_MODE, groups: env.optional }, clock()), handlers: db => jobHandlers(db, runner, alerts, stripe), schedules: builtInSchedules, listeners: [(db, signal) => listenToBluesky(db, logger, live, signal, clock)], props: [(_db, signal) => serveUntil(logger, openOutlet(logger, PUBLIC_WEB), sockets.outlet, signal)] },
    clock
  );
});
