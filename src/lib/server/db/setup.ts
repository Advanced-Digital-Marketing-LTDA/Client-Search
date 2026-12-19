import type pg from 'pg';
import type { Logger } from 'pino';
import { withClient } from './client.js';
import { scramVerifier } from './scram.js';

/** Role and database names this setup will create. Anything else is refused before it reaches SQL. */
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
/** Role passwords: long enough to resist guessing, and plain enough to need no escaping in a URL. */
const PASSWORD = /^[A-Za-z0-9]{24,}$/;

interface Target {
  role: string;
  password: string;
  database: string;
}

function targetOf(name: string, value: string): Target {
  const url = new URL(value);
  const role = url.username;
  const database = url.pathname.slice(1);
  for (const [part, text] of [
    ['role', role],
    ['database', database]
  ] as const) {
    if (!IDENTIFIER.test(text)) throw new Error(`${name}: the ${part} name must be lower-case letters, digits and underscores, starting with a letter or underscore`);
  }
  if (!PASSWORD.test(url.password)) throw new Error(`${name}: the password must be at least 24 letters and digits`);
  return { role, password: url.password, database };
}

/**
 * One-time, repeatable database setup run as a superuser. It creates the owner role from MIGRATION_DATABASE_URL, the
 * app role from DATABASE_URL and the database they name, then limits the app role to reading and writing rows:
 * it can't create, alter or drop anything, and the tables later migrations add are granted to it automatically.
 * Passwords are sent as SCRAM verifiers, so they never appear in Postgres's logs.
 */
export async function setupDatabase({ setupUrl, migrationUrl, appUrl, logger }: { setupUrl: string; migrationUrl: string; appUrl: string; logger: Logger }): Promise<void> {
  const owner = targetOf('MIGRATION_DATABASE_URL', migrationUrl);
  const app = targetOf('DATABASE_URL', appUrl);
  if (owner.database !== app.database) throw new Error('MIGRATION_DATABASE_URL and DATABASE_URL must name the same database');
  if (owner.role === app.role) throw new Error('MIGRATION_DATABASE_URL and DATABASE_URL must use different roles');
  const run = async (client: pg.Client, step: string, statement: string) => {
    logger.debug({ step }, 'Database setup step');
    await client.query(statement);
  };

  await withClient(setupUrl, logger, async admin => {
    const database = admin.escapeIdentifier(owner.database);
    await ensureRole(admin, owner, logger);
    await ensureRole(admin, app, logger);
    const exists = await admin.query('select 1 from pg_database where datname = $1', [owner.database]);
    if (exists.rowCount === 0) {
      await run(admin, 'create database', `create database ${database} owner ${admin.escapeIdentifier(owner.role)}`);
      logger.info({ database: owner.database, owner: owner.role }, 'Database created');
    } else {
      await run(admin, 'set database owner', `alter database ${database} owner to ${admin.escapeIdentifier(owner.role)}`);
      logger.debug({ database: owner.database }, 'Database exists');
    }
    await run(admin, 'revoke database access from public', `revoke all on database ${database} from public`);
    await run(admin, 'let the app role connect', `grant connect on database ${database} to ${admin.escapeIdentifier(app.role)}`);
  });

  const scoped = new URL(setupUrl);
  scoped.pathname = `/${owner.database}`;
  await withClient(scoped.href, logger, async inDatabase => {
    const ownerId = inDatabase.escapeIdentifier(owner.role);
    const appId = inDatabase.escapeIdentifier(app.role);
    await run(inDatabase, 'set schema owner', `alter schema public owner to ${ownerId}`);
    await run(inDatabase, 'revoke schema access from public', 'revoke all on schema public from public');
    await run(inDatabase, 'let the app role use the schema', `grant usage on schema public to ${appId}`);
    await run(inDatabase, 'grant existing tables', `grant select, insert, update, delete on all tables in schema public to ${appId}`);
    await run(inDatabase, 'grant existing sequences', `grant usage, select on all sequences in schema public to ${appId}`);
    await run(inDatabase, 'grant future tables', `alter default privileges for role ${ownerId} in schema public grant select, insert, update, delete on tables to ${appId}`);
    await run(inDatabase, 'grant future sequences', `alter default privileges for role ${ownerId} in schema public grant usage, select on sequences to ${appId}`);
    logger.info({ database: owner.database, owner: owner.role, app: app.role }, 'Database roles and privileges set');
  });
}

async function ensureRole(client: pg.Client, target: Target, logger: Logger): Promise<void> {
  const exists = await client.query('select 1 from pg_roles where rolname = $1', [target.role]);
  const verb = exists.rowCount === 0 ? 'create' : 'alter';
  await client.query(`${verb} role ${client.escapeIdentifier(target.role)} with login nosuperuser nocreatedb nocreaterole noinherit password ${client.escapeLiteral(scramVerifier(target.password))}`);
  logger.info({ role: target.role }, verb === 'create' ? 'Database role created' : 'Database role updated');
}
