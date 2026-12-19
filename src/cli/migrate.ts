import { runCommand } from '#lib/server/cli.js';
import { runMigrations } from '#lib/server/db/migrate.js';
import { loadMigrationEnv } from '#lib/server/env.js';
import { createLogger, installProcessHandlers } from '#lib/server/log.js';

const logger = createLogger('migrate');
installProcessHandlers({ logger });
await runCommand(logger, 'migrate', () => runMigrations(loadMigrationEnv().MIGRATION_DATABASE_URL, logger, 'drizzle'));
