import { runCommand } from '#lib/server/cli.js';
import { loadRetentionEnv } from '#lib/server/env.js';
import { createLogger, installProcessHandlers } from '#lib/server/log.js';
import { runRetention } from '#lib/server/retention.js';

const logger = createLogger('retention');
installProcessHandlers({ logger });
await runCommand(logger, 'retention', async () => {
  await runRetention(loadRetentionEnv().DATABASE_URL, logger, new Date());
});
