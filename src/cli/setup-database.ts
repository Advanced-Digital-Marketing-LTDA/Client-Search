import { runCommand } from '#lib/server/cli.js';
import { setupDatabase } from '#lib/server/db/setup.js';
import { loadSetupEnv } from '#lib/server/env.js';
import { createLogger, installProcessHandlers } from '#lib/server/log.js';

const logger = createLogger('setup');
installProcessHandlers({ logger });
await runCommand(logger, 'setup-database', async () => {
  const env = loadSetupEnv();
  await setupDatabase({ setupUrl: env.DATABASE_SETUP_URL, migrationUrl: env.MIGRATION_DATABASE_URL, appUrl: env.DATABASE_URL, logger });
});
