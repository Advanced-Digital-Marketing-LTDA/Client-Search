import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { dropDatabase, urlFor } from '../testing/global-setup.js';
import { appConnection } from '../testing/database.js';
import { captureLogs } from '../testing/log-capture.js';

const quiet = captureLogs('setup').logger;
import { runMigrations } from './migrate.js';
import { withClient } from './client.js';
import { setupDatabase } from './setup.js';

const errorCode = (promise: Promise<unknown>) =>
  promise.then(
    () => 'no error',
    (error: unknown) => (error as { code?: string }).code
  );

describe('the app role', () => {
  const { pool } = appConnection();
  afterAll(() => pool.end());

  it('reads and writes rows', async () => {
    const inserted = await pool.query<{ id: string }>("insert into workspaces (name) values ('Role check') returning id");
    const id = inserted.rows[0]?.id;
    expect((await pool.query('update workspaces set name = $2 where id = $1', [id, 'Renamed'])).rowCount).toBe(1);
    expect((await pool.query('select name from workspaces where id = $1', [id])).rows).toEqual([{ name: 'Renamed' }]);
    expect((await pool.query('delete from workspaces where id = $1', [id])).rowCount).toBe(1);
  });

  it('cannot create, alter, drop or empty tables, or read the migration history', async () => {
    for (const statement of [
      'create table intruder (id int)',
      'alter table workspaces add column intruder text',
      'drop table workspace_finds',
      'truncate finds cascade',
      'create schema intruder',
      'select * from drizzle.__drizzle_migrations'
    ]) {
      expect(await errorCode(pool.query(statement)), statement).toBe('42501');
    }
  });

  it('cannot run migrations', async () => {
    const failure = await runMigrations(inject('databaseUrl'), captureLogs().logger, 'drizzle').then(
      () => undefined,
      (error: unknown) => error as { cause?: { code?: string } }
    );
    expect(failure?.cause?.code).toBe('42501');
  });
});

describe('withClient', () => {
  it('closes its connection after the work succeeds or fails', async () => {
    let used: pg.Client | undefined;
    expect(await withClient(inject('databaseUrl'), quiet, async client => { used = client; return (await client.query('select 2 as n')).rows; })).toEqual([{ n: 2 }]);
    await expect(used?.query('select 1')).rejects.toThrow(/not queryable/);
    await expect(withClient(inject('databaseUrl'), quiet, async client => { used = client; throw new Error('work failed'); })).rejects.toThrow('work failed');
    await expect(used?.query('select 1')).rejects.toThrow(/not queryable/);
  });
});

describe('setupDatabase', () => {
  const setupUrl = inject('setupDatabaseUrl');
  const id = randomBytes(4).toString('hex');
  const names = { database: `cs_setup_${id}`, owner: `cs_setup_owner_${id}`, app: `cs_setup_app_${id}`, secondApp: `cs_setup_app2_${id}`, outsider: `cs_setup_out_${id}` };
  const ownerUrl = (password: string) => urlFor(setupUrl, names.owner, password, names.database);
  const appUrl = (password: string) => urlFor(setupUrl, names.app, password, names.database);
  afterAll(() => dropDatabase(setupUrl, names.database, [names.app, names.secondApp, names.outsider, names.owner]));
  const scopedSetupUrl = () => urlFor(setupUrl, new URL(setupUrl).username, decodeURIComponent(new URL(setupUrl).password), names.database);

  async function canConnect(url: string): Promise<boolean> {
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      return true;
    } catch {
      return false;
    } finally {
      await client.end();
    }
  }

  it('creates both roles and the database, logs each step without passwords, and can run again to rotate passwords', async () => {
    const capture = captureLogs('setup');
    await setupDatabase({ setupUrl, migrationUrl: ownerUrl('firstOwner0000000000000000'), appUrl: appUrl('firstApp000000000000000000'), logger: capture.logger });
    expect(capture.lines().filter(line => line.msg === 'Database setup step').map(line => line.step)).toEqual([
      'create database',
      'revoke database access from public',
      'let the app role connect',
      'set schema owner',
      'revoke schema access from public',
      'let the app role use the schema',
      'grant existing tables',
      'grant existing sequences',
      'grant future tables',
      'grant future sequences'
    ]);
    expect(capture.lines().filter(line => line.msg !== 'Database setup step')).toMatchObject([
      { level: 30, role: names.owner, msg: 'Database role created' },
      { level: 30, role: names.app, msg: 'Database role created' },
      { level: 30, database: names.database, owner: names.owner, msg: 'Database created' },
      { level: 30, database: names.database, owner: names.owner, app: names.app, msg: 'Database roles and privileges set' }
    ]);
    expect(capture.raw()).not.toContain('firstOwner');
    expect(capture.raw()).not.toContain('firstApp');
    expect(await canConnect(appUrl('firstApp000000000000000000'))).toBe(true);

    await setupDatabase({ setupUrl, migrationUrl: ownerUrl('secondOwner000000000000000'), appUrl: appUrl('secondApp00000000000000000'), logger: captureLogs('setup').logger });
    expect(await canConnect(appUrl('firstApp000000000000000000'))).toBe(false);
    expect(await canConnect(appUrl('secondApp00000000000000000'))).toBe(true);
    expect(await canConnect(ownerUrl('secondOwner000000000000000'))).toBe(true);
  });

  it('grants the app role the tables that migrations create after setup', async () => {
    await runMigrations(ownerUrl('secondOwner000000000000000'), captureLogs('migrate').logger, 'drizzle');
    const app = new pg.Client({ connectionString: appUrl('secondApp00000000000000000') });
    await app.connect();
    try {
      expect((await app.query("insert into workspaces (name) values ('After setup') returning name")).rows).toEqual([{ name: 'After setup' }]);
    } finally {
      await app.end();
    }
  });

  it('grants the app role sequences of tables the owner adds later', async () => {
    await withClient(ownerUrl('secondOwner000000000000000'), quiet, owner => owner.query('create table sequence_check (id serial primary key, label text not null)'));
    const inserted = await withClient(appUrl('secondApp00000000000000000'), quiet, app => app.query("insert into sequence_check (label) values ('a'), ('b') returning id"));
    expect(inserted.rows).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('on a rerun, restores ownership and grants a new app role the tables that already exist', async () => {
    await withClient(setupUrl, quiet, admin => admin.query(`alter database ${names.database} owner to ${new URL(setupUrl).username}`));
    const capture = captureLogs('setup');
    await setupDatabase({ setupUrl, migrationUrl: ownerUrl('secondOwner000000000000000'), appUrl: urlFor(setupUrl, names.secondApp, 'secondAppRole0000000000000', names.database), logger: capture.logger });
    expect(capture.lines().filter(line => line.msg !== 'Database setup step')).toMatchObject([
      { level: 30, role: names.owner, msg: 'Database role updated' },
      { level: 30, role: names.secondApp, msg: 'Database role created' },
      { level: 20, database: names.database, msg: 'Database exists' },
      { level: 30, msg: 'Database roles and privileges set' }
    ]);
    const owners = await withClient(scopedSetupUrl(), quiet, admin =>
      admin.query("select (select datdba::regrole::text from pg_database where datname = current_database()) as database, (select nspowner::regrole::text from pg_namespace where nspname = 'public') as schema")
    );
    expect(owners.rows).toEqual([{ database: names.owner, schema: names.owner }]);
    const rows = await withClient(urlFor(setupUrl, names.secondApp, 'secondAppRole0000000000000', names.database), quiet, async app => [
      ...(await app.query("insert into workspaces (name) values ('Second app') returning name")).rows,
      ...(await app.query("insert into sequence_check (label) values ('c') returning id")).rows
    ]);
    expect(rows).toEqual([{ name: 'Second app' }, { id: 3 }]);
  });

  it('keeps every other role out of the database and its schema', async () => {
    await withClient(setupUrl, quiet, admin => admin.query(`create role ${names.outsider} login password 'outsider'`));
    expect(await canConnect(urlFor(setupUrl, names.outsider, 'outsider', names.database))).toBe(false);
    const privileges = await withClient(scopedSetupUrl(), quiet, admin =>
      admin.query("select has_database_privilege($1, current_database(), 'connect') as connect, has_schema_privilege($1, 'public', 'usage') as usage, has_schema_privilege($1, 'public', 'create') as create", [names.outsider])
    );
    expect(privileges.rows).toEqual([{ connect: false, usage: false, create: false }]);
  });

  it('gives roles no superuser, database or role creation rights', async () => {
    const admin = new pg.Client({ connectionString: setupUrl });
    await admin.connect();
    try {
      const { rows } = await admin.query('select rolname, rolsuper, rolcreatedb, rolcreaterole, rolcanlogin from pg_roles where rolname = any($1) order by rolname', [[names.owner, names.app]]);
      expect(rows).toEqual([
        { rolname: names.app, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolcanlogin: true },
        { rolname: names.owner, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolcanlogin: true }
      ]);
    } finally {
      await admin.end();
    }
  });

  it('refuses names that are not plain lower-case identifiers before running any SQL', async () => {
    const logger = captureLogs('setup').logger;
    await expect(setupDatabase({ setupUrl, migrationUrl: urlFor(setupUrl, 'Owner-1', 'Password0000000000000000', names.database), appUrl: appUrl('Password0000000000000000'), logger })).rejects.toThrow(
      'MIGRATION_DATABASE_URL: the role name must be lower-case letters, digits and underscores, starting with a letter or underscore'
    );
    await expect(setupDatabase({ setupUrl, migrationUrl: ownerUrl('Password0000000000000000'), appUrl: urlFor(setupUrl, names.app, 'Password0000000000000000', 'bad;drop'), logger })).rejects.toThrow(
      'DATABASE_URL: the database name must be lower-case letters, digits and underscores, starting with a letter or underscore'
    );
    await expect(setupDatabase({ setupUrl, migrationUrl: urlFor(setupUrl, 'a'.repeat(64), 'Password0000000000000000', names.database), appUrl: appUrl('Password0000000000000000'), logger })).rejects.toThrow(/role name/);
  });

  it('refuses a password shorter than 24 characters or with anything but letters and digits', async () => {
    const logger = captureLogs('setup').logger;
    for (const password of ['Short0000000000000000000'.slice(0, 23), 'Password-000000000000000', 'Password%2500000000000000']) {
      await expect(setupDatabase({ setupUrl, migrationUrl: ownerUrl(password), appUrl: appUrl('Password0000000000000000'), logger })).rejects.toThrow('MIGRATION_DATABASE_URL: the password must be at least 24 letters and digits');
    }
  });

  it('stores role passwords only as SCRAM verifiers', async () => {
    const stored = await withClient(setupUrl, quiet, admin => admin.query<{ rolpassword: string }>('select rolpassword from pg_authid where rolname = any($1)', [[names.owner, names.app]]));
    expect(stored.rows).toHaveLength(2);
    for (const row of stored.rows) expect(row.rolpassword).toMatch(/^SCRAM-SHA-256\$4096:/);
  });

  it('refuses two roles that are the same or two different databases', async () => {
    const logger = captureLogs('setup').logger;
    await expect(setupDatabase({ setupUrl, migrationUrl: ownerUrl('Password0000000000000000'), appUrl: urlFor(setupUrl, names.owner, 'Password0000000000000000', names.database), logger })).rejects.toThrow('MIGRATION_DATABASE_URL and DATABASE_URL must use different roles');
    await expect(setupDatabase({ setupUrl, migrationUrl: ownerUrl('Password0000000000000000'), appUrl: urlFor(setupUrl, names.app, 'Password0000000000000000', `${names.database}_other`), logger })).rejects.toThrow('MIGRATION_DATABASE_URL and DATABASE_URL must name the same database');
  });
});
