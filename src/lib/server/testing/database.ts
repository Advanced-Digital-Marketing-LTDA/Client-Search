import { inject } from 'vitest';
import { connect, type Connection } from '../db/client.js';
import { captureLogs } from './log-capture.js';

/**
 * A pool on this run's test database as the app role, the same role the web server uses. A test that watches its own
 * sessions in pg_stat_activity gives it an application name no other pool uses.
 */
export function appConnection(applicationName = 'clientsearch-test'): Connection & { logs: ReturnType<typeof captureLogs> } {
  const logs = captureLogs();
  return { ...connect(inject('databaseUrl'), logs.logger, { applicationName, max: 2 }), logs };
}

/** A pool on the same database as the owner role, which runs migrations. */
export function ownerConnection(): Connection {
  return connect(inject('migrationDatabaseUrl'), captureLogs().logger, { applicationName: 'clientsearch-test-owner', max: 1 });
}

/** A URL on the test server's port 1, where nothing listens, for testing connection failures. */
export function unreachableUrl(): string {
  const url = new URL(inject('databaseUrl'));
  url.port = '1';
  return url.href;
}
