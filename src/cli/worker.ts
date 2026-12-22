import { runCommand } from '#lib/server/cli.js';
import { loadWorkerEnv } from '#lib/server/env.js';
import { builtInSchedules, jobHandlers } from '#lib/server/jobs/kinds.js';
import { runWorkerProcess } from '#lib/server/jobs/process.js';
import { createLogger, installProcessHandlers } from '#lib/server/log.js';
import { keySettingsOf } from '#lib/server/providers/keys.js';
import { SEARCH_ENDPOINTS } from '#lib/server/search/adapter.js';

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
  const runner = { keys: keySettingsOf(env, logger), endpoints: SEARCH_ENDPOINTS };
  return runWorkerProcess(env, logger, stop.signal, { handlers: db => jobHandlers(db, runner), schedules: builtInSchedules }, () => new Date());
});
