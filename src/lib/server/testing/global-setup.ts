import { randomBytes } from 'node:crypto';
import type { TestProject } from 'vitest/node';
import { runMigrations } from '../db/migrate.js';
import { z } from 'zod';
import { withClient } from '../db/client.js';
import { setupDatabase } from '../db/setup.js';
import { databaseUrl, parseEnv } from '../env.js';
import { createLogger } from '../log.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The app role's connection to this run's database. */
    databaseUrl: string;
    /** The owner role's connection, which runs migrations. */
    migrationDatabaseUrl: string;
    /** The superuser connection the run was set up with. */
    setupDatabaseUrl: string;
  }
}

/** A connection URL to the same server as `base`, as another role and database. */
export function urlFor(base: string, role: string, password: string, database: string): string {
  const url = new URL(base);
  url.username = role;
  url.password = password;
  url.pathname = `/${database}`;
  return url.href;
}

/** Shows only warnings and errors from setting up and dropping the test database, so its routine steps stay out of the test output. */
const warnings = createLogger('setup', process.stderr, { LOG_LEVEL: 'warn' });

/** Drops a database and its two roles; used after a run and by tests that make their own. */
export async function dropDatabase(setupUrl: string, database: string, roles: string[]): Promise<void> {
  await withClient(setupUrl, warnings, async admin => {
    await admin.query(`drop database if exists ${admin.escapeIdentifier(database)} with (force)`);
    for (const role of roles) await admin.query(`drop role if exists ${admin.escapeIdentifier(role)}`);
  });
}

/**
 * Each test run gets its own database and roles on a real Postgres, set up and migrated by the same code production
 * uses, and dropped afterwards. TEST_DATABASE_SETUP_URL is a superuser connection to that server.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  if (!process.env.TEST_DATABASE_SETUP_URL) throw new Error('Set TEST_DATABASE_SETUP_URL to a superuser connection to a test Postgres, for example postgres://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable');
  const setupUrl = parseEnv(z.object({ TEST_DATABASE_SETUP_URL: databaseUrl }), process.env).TEST_DATABASE_SETUP_URL;
  const id = randomBytes(4).toString('hex');
  const database = `clientsearch_test_${id}`;
  const owner = `cs_owner_${id}`;
  const app = `cs_app_${id}`;
  const migrationUrl = urlFor(setupUrl, owner, randomBytes(16).toString('hex'), database);
  const appUrl = urlFor(setupUrl, app, randomBytes(16).toString('hex'), database);
  await setupDatabase({ setupUrl, migrationUrl, appUrl, logger: warnings });
  await runMigrations(migrationUrl, warnings, 'drizzle');
  project.provide('databaseUrl', appUrl);
  project.provide('migrationDatabaseUrl', migrationUrl);
  project.provide('setupDatabaseUrl', setupUrl);
  return () => dropDatabase(setupUrl, database, [app, owner]);
}
