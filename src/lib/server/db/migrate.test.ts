import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, inject, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { ownerConnection } from '../testing/database.js';
import { dropDatabase, urlFor } from '../testing/global-setup.js';
import { withClient } from './client.js';
import { MIGRATION_LOCK, runMigrations } from './migrate.js';
import { setupDatabase } from './setup.js';

const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8')) as { entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[] };

type Entry = (typeof journal.entries)[number];

/** A copy of the real migrations folder with other journal entries, and some of its SQL files written anew. */
function copyWith(entries: Entry[], sql: Record<string, string>): string {
  const folder = mkdtempSync(join(tmpdir(), 'cs-migrations-'));
  mkdirSync(join(folder, 'meta'));
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ version: '7', dialect: 'postgresql', entries }));
  for (const { tag } of entries) writeFileSync(join(folder, `${tag}.sql`), sql[tag] ?? readFileSync(join('drizzle', `${tag}.sql`)));
  return folder;
}

const added = (tag: string, when: number): Entry => ({ idx: journal.entries.length, version: '7', when, tag, breakpoints: true });

/** A database of its own, set up and not migrated yet, and the owner role's URL to it. */
async function emptyDatabase(): Promise<{ migrationUrl: string; drop: () => Promise<void> }> {
  const setupUrl = inject('setupDatabaseUrl');
  const id = randomBytes(4).toString('hex');
  const [database, owner, app] = [`cs_migrate_${id}`, `cs_migrate_owner_${id}`, `cs_migrate_app_${id}`];
  const urlOf = (role: string) => urlFor(setupUrl, role, randomBytes(16).toString('hex'), database);
  const migrationUrl = urlOf(owner);
  await setupDatabase({ setupUrl, migrationUrl, appUrl: urlOf(app), logger: captureLogs('setup').logger });
  return { migrationUrl, drop: () => dropDatabase(setupUrl, database, [app, owner]) };
}

describe('runMigrations', () => {
  it('lets the web server and the worker migrate at once: one applies everything, the others wait for it and find nothing to do', async () => {
    const { migrationUrl, drop } = await emptyDatabase();
    try {
      const captures = [captureLogs('migrate'), captureLogs('migrate'), captureLogs('migrate')];
      await Promise.all(captures.map(capture => runMigrations(migrationUrl, capture.logger, 'drizzle')));
      for (const capture of captures) expect(capture.lines().find(line => line.msg === 'Migrations up to date')).toMatchObject({ applied: journal.entries.length });
      expect(captures.filter(capture => capture.lines().some(line => line.msg === 'Another process is migrating; waiting for it'))).toHaveLength(2);
    } finally {
      await drop();
    }
  });

  it.each([
    { does: 'sell a service', column: 'sells', before: 41, value: 'service' },
    { does: 'charge by the job', column: 'charges', before: 43, value: 'job' },
    { does: 'look for posts in English', column: 'language', before: 46, value: 'en' }
  ])('has every search saved before the choice $does, and refuses one that does not say', async ({ column, before, value }) => {
    const { migrationUrl, drop } = await emptyDatabase();
    const { logger } = captureLogs('migrate');
    try {
      await runMigrations(migrationUrl, logger, copyWith(journal.entries.filter(({ idx }) => idx < before), {}));
      await withClient(migrationUrl, logger, async client => {
        await client.query("insert into workspaces (id, name) values ('5f0f7a4e-6f0b-4a53-9d0e-0c6a3f3c1a11', 'Pools')");
        await client.query("insert into searches (workspace_id, name, phrases, exclusions, routes, look_back, frequency) values ('5f0f7a4e-6f0b-4a53-9d0e-0c6a3f3c1a11', 'Pools', '{need a pool}', '{}', '[]', '24h', '1h')");
      });
      await runMigrations(migrationUrl, logger, 'drizzle');
      await withClient(migrationUrl, logger, async client => {
        expect((await client.query(`select ${column} from searches`)).rows).toEqual([{ [column]: value }]);
        await expect(client.query(`update searches set ${column} = null`)).rejects.toMatchObject({ code: '23502', column });
      });
    } finally {
      await drop();
    }
  });

  it('starts a search saved without a lowest score at 30, and leaves every saved one as it was', async () => {
    const { migrationUrl, drop } = await emptyDatabase();
    const { logger } = captureLogs('migrate');
    const workspace = '5f0f7a4e-6f0b-4a53-9d0e-0c6a3f3c1a11';
    const add = (client: Parameters<Parameters<typeof withClient>[2]>[0], name: string, minScore?: number) =>
      client.query(`insert into searches (workspace_id, name, phrases, exclusions, routes, look_back, frequency, charges, language, min_score) values ($1, $2, '{need a pool}', '{}', '[]', '24h', '1h', 'job', 'en', ${minScore ?? 'default'})`, [workspace, name]);
    try {
      await runMigrations(migrationUrl, logger, copyWith(journal.entries.filter(({ idx }) => idx < 50), {}));
      await withClient(migrationUrl, logger, async client => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [workspace, 'Pools']);
        await add(client, 'a started at 40');
        await add(client, 'b picked 85', 85);
      });
      await runMigrations(migrationUrl, logger, 'drizzle');
      await withClient(migrationUrl, logger, async client => {
        await add(client, 'c new');
        expect((await client.query('select name, min_score from searches order by name')).rows).toEqual([
          { name: 'a started at 40', min_score: 40 },
          { name: 'b picked 85', min_score: 85 },
          { name: 'c new', min_score: 30 }
        ]);
      });
    } finally {
      await drop();
    }
  });

  it('keeps every smallest budget and every priced find as the dollars they were in', async () => {
    const { migrationUrl, drop } = await emptyDatabase();
    const { logger } = captureLogs('migrate');
    const [workspace, priced, unpriced] = ['5f0f7a4e-6f0b-4a53-9d0e-0c6a3f3c1a11', '5f0f7a4e-6f0b-4a53-9d0e-0c6a3f3c1a12', '5f0f7a4e-6f0b-4a53-9d0e-0c6a3f3c1a13'];
    try {
      await runMigrations(migrationUrl, logger, copyWith(journal.entries.filter(({ idx }) => idx < 46), {}));
      await withClient(migrationUrl, logger, async client => {
        await client.query('insert into workspaces (id, name) values ($1, $2)', [workspace, 'Pools']);
        await client.query("insert into queries (hash, provider, text, exclusions, sites, frequency, covered_until, next_run_at) values ($1, 'exa', 'need a pool', '{}', '{}', '1h', now(), now())", ['a'.repeat(64)]);
        const saved: [string, string | null][] = [['two', '[{"amount": 900, "unit": "project"}, {"amount": 49.5, "unit": "design"}]'], ['none', '[]'], ['old', null]];
        for (const [name, budgets] of saved) await client.query("insert into searches (workspace_id, name, phrases, exclusions, routes, look_back, frequency, min_budgets) values ($1, $2, '{need a pool}', '{}', '[]', '24h', '1h', $3)", [workspace, name, budgets]);
        for (const [id, amount, unit] of [[priced, 30, 'design'], [unpriced, null, null]]) {
          await client.query("insert into finds (id, url, url_hash, site) values ($1, $2, $3, 'reddit')", [id, `https://www.reddit.com/${id}`, String(id).replaceAll('-', '').repeat(2)]);
          await client.query('insert into workspace_finds (workspace_id, find_id) values ($1, $2)', [workspace, id]);
          await client.query("insert into find_scores (workspace_id, find_id, type, intent, summary, budget_amount, budget_unit, scored_at) values ($1, $2, 'gig', 80, 'Wants logos.', $3, $4, now())", [workspace, id, amount, unit]);
        }
      });
      await runMigrations(migrationUrl, logger, 'drizzle');
      await withClient(migrationUrl, logger, async client => {
        expect((await client.query('select name, min_budgets from searches order by name')).rows).toEqual([
          { name: 'none', min_budgets: [] },
          { name: 'old', min_budgets: null },
          { name: 'two', min_budgets: [{ amount: 900, unit: 'project', currency: 'USD' }, { amount: 49.5, unit: 'design', currency: 'USD' }] }
        ]);
        expect((await client.query('select budget_amount, budget_currency from find_scores order by find_id')).rows).toEqual([{ budget_amount: 30, budget_currency: 'USD' }, { budget_amount: null, budget_currency: null }]);
        expect((await client.query('select search_language as language from workspaces union all select language from searches union all select language from queries')).rows).toEqual(Array.from({ length: 5 }, () => ({ language: 'en' })));
        await expect(client.query('update find_scores set budget_currency = null')).rejects.toMatchObject({ code: '23514', constraint: 'find_scores_priced_in' });
      });
    } finally {
      await drop();
    }
  });

  it('gives up, saying why, when another process keeps the migrations to itself', async () => {
    const { migrationUrl, drop } = await emptyDatabase();
    try {
      await withClient(migrationUrl, captureLogs('migrate').logger, async holder => {
        await holder.query('select pg_advisory_lock($1)', [MIGRATION_LOCK]);
        const started = Date.now();
        await expect(runMigrations(migrationUrl, captureLogs('migrate').logger, 'drizzle', { waitMs: 600, retryMs: 50 })).rejects.toThrow('Another process has been migrating this database for 600 ms');
        expect(Date.now() - started).toBeGreaterThanOrEqual(600);
        expect((await holder.query("select to_regclass('public.workspaces') as made")).rows).toEqual([{ made: null }]);
      });
      await runMigrations(migrationUrl, captureLogs('migrate').logger, 'drizzle');
    } finally {
      await drop();
    }
  });

  it('has applied every migration in the journal, and running again changes nothing and says so', async () => {
    const capture = captureLogs('migrate');
    await runMigrations(inject('migrationDatabaseUrl'), capture.logger, 'drizzle');
    expect(capture.lines().filter(line => line.level === 30)).toMatchObject([
      { msg: 'Applying migrations', migrationsFolder: 'drizzle' },
      { msg: 'Migrations up to date', applied: journal.entries.length }
    ]);
    const { pool } = ownerConnection();
    try {
      const { rows } = await pool.query<{ table_name: string }>("select table_name from information_schema.tables where table_schema = 'public' order by table_name");
      expect(rows.map(row => row.table_name)).toEqual(['access_logs', 'actions', 'billing_accounts', 'business_profiles', 'businesses', 'checkouts', 'client_days', 'client_reports', 'client_tasks', 'clients', 'communities', 'community_posts', 'credit_entries', 'declined_posts', 'email_tokens', 'expired_finds', 'find_ratings', 'find_scores', 'finds', 'job_schedules', 'jobs', 'lifetime_places', 'map_searches', 'map_sightings', 'map_watches', 'memberships', 'notification_businesses', 'notification_finds', 'notifications', 'openings', 'passkeys', 'provider_keys', 'push_devices', 'queries', 'query_runs', 'rate_limits', 'recovery_codes', 'reply_ideas', 'search_queries', 'search_usage_days', 'searches', 'security_events', 'security_incidents', 'sessions', 'settings_reports', 'stream_cursors', 'telegram_chats', 'telegram_links', 'top_ups', 'totp_credentials', 'usage_days', 'users', 'webauthn_challenges', 'website_checks', 'websites', 'worker_heartbeats', 'workspace_businesses', 'workspace_finds', 'workspaces']);
    } finally {
      await pool.end();
    }
  });

  it('fails loudly when the migrations folder is missing', async () => {
    await expect(runMigrations(inject('migrationDatabaseUrl'), captureLogs('migrate').logger, 'no-such-folder')).rejects.toThrow("Can't find meta/_journal.json file");
  });

  it('rolls back a migration that fails part way, and closes its connection', async () => {
    const folder = copyWith([...journal.entries, added('9999_fails', Date.now() + 86_400_000)], { '9999_fails': 'create table rollback_probe (id integer);\n--> statement-breakpoint\nselect 1 / 0;' });

    await expect(runMigrations(inject('migrationDatabaseUrl'), captureLogs('migrate').logger, folder)).rejects.toThrow(/^Failed query: \nselect 1 \/ 0;/);
    const { pool } = ownerConnection();
    try {
      const probe = await pool.query("select to_regclass('public.rollback_probe') as probe");
      expect(probe.rows).toEqual([{ probe: null }]);
      const applied = await pool.query<{ count: number }>('select count(*)::int as count from drizzle.__drizzle_migrations');
      expect(applied.rows).toEqual([{ count: journal.entries.length }]);
      const open = await pool.query<{ count: number }>("select count(*)::int as count from pg_stat_activity where application_name = 'clientsearch-migrate' and datname = current_database() and usename = current_user");
      expect(open.rows).toEqual([{ count: 0 }]);
    } finally {
      await pool.end();
    }
  });

  it('fails when a migration is older than one already applied, instead of skipping it and reporting success', async () => {
    const folder = copyWith([...journal.entries, added('9999_late', journal.entries[0]!.when + 1)], { '9999_late': 'create table late_probe (id integer);' });
    const capture = captureLogs('migrate');
    await expect(runMigrations(inject('migrationDatabaseUrl'), capture.logger, folder)).rejects.toThrow('The database does not match the migrations folder; not applied as written: 9999_late');
    expect(capture.lines().some(line => line.msg === 'Migrations up to date')).toBe(false);
  });

  it('fails when a skipped migration has the same SQL as an applied one', async () => {
    const { tag, when } = journal.entries[1]!;
    const folder = copyWith([...journal.entries, added('9999_again', when + 1)], { '9999_again': readFileSync(join('drizzle', `${tag}.sql`), 'utf8') });
    await expect(runMigrations(inject('migrationDatabaseUrl'), captureLogs('migrate').logger, folder)).rejects.toThrow(/not applied as written: 9999_again$/);
  });

  it('fails when an applied migration was edited afterwards, and names only that one', async () => {
    const { tag } = journal.entries[1]!;
    const folder = copyWith(journal.entries, { [tag]: 'select 1;' });
    await expect(runMigrations(inject('migrationDatabaseUrl'), captureLogs('migrate').logger, folder)).rejects.toThrow(new RegExp(`not applied as written: ${tag}$`));
  });
});
