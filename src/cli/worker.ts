import { runCommand } from '#lib/server/cli.js';
import { loadWorkerEnv } from '#lib/server/env.js';
import { builtInSchedules, jobHandlers } from '#lib/server/jobs/kinds.js';
import { runWorkerProcess } from '#lib/server/jobs/process.js';
import { createLogger, installProcessHandlers } from '#lib/server/log.js';

const logger = createLogger('worker');
installProcessHandlers({ logger });
const stop = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    logger.info({ signal }, 'Stop requested; the worker stops once its current job is finished');
    stop.abort();
  });
}
await runCommand(logger, 'worker', () => runWorkerProcess(loadWorkerEnv(), logger, stop.signal, { handlers: jobHandlers, schedules: builtInSchedules }, () => new Date()));
