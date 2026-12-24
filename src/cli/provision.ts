import { runCommand } from '#lib/server/cli.js';
import { coolifyAt } from '#lib/server/deploy/coolify.js';
import { provision } from '#lib/server/deploy/provision.js';
import { loadProvisionEnv } from '#lib/server/env.js';
import { createLogger, installProcessHandlers } from '#lib/server/log.js';

const logger = createLogger('provision');
installProcessHandlers({ logger });
const stop = new AbortController();
// A cancelled workflow ends the call it is in, and the log says so.
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort(new Error(`Stopped by ${signal}`)));
await runCommand(logger, 'provision', () => {
  const { COOLIFY_URL: url, COOLIFY_TOKEN: token, GITHUB_REPOSITORY: repository } = loadProvisionEnv();
  // A build and its health check take minutes: up to 15 for each step.
  return provision({ ask: coolifyAt({ url, token }, logger, stop.signal), logger, repository, poll: { everyMs: 5_000, times: 180 } });
});
