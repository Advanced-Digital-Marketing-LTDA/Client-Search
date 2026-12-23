import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, inject, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { ownerConnection } from '../testing/database.js';
import { runMigrations } from './migrate.js';

const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8')) as { entries: { tag: string }[] };

describe('runMigrations', () => {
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
      expect(rows.map(row => row.table_name)).toEqual(['access_logs', 'actions', 'billing_accounts', 'business_profiles', 'checkouts', 'client_days', 'client_reports', 'client_tasks', 'clients', 'communities', 'community_posts', 'credit_entries', 'email_tokens', 'expired_finds', 'find_ratings', 'find_scores', 'finds', 'job_schedules', 'jobs', 'lifetime_places', 'memberships', 'notification_finds', 'notifications', 'passkeys', 'provider_keys', 'push_devices', 'queries', 'query_runs', 'rate_limits', 'recovery_codes', 'reply_ideas', 'search_queries', 'search_usage_days', 'searches', 'security_events', 'security_incidents', 'sessions', 'stream_cursors', 'telegram_chats', 'telegram_links', 'top_ups', 'totp_credentials', 'usage_days', 'users', 'webauthn_challenges', 'worker_heartbeats', 'workspace_finds', 'workspaces']);
    } finally {
      await pool.end();
    }
  });

  it('fails loudly when the migrations folder is missing', async () => {
    await expect(runMigrations(inject('migrationDatabaseUrl'), captureLogs('migrate').logger, 'no-such-folder')).rejects.toThrow("Can't find meta/_journal.json file");
  });

  it('rolls back a migration that fails part way, and closes its connection', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'cs-migrations-'));
    mkdirSync(join(folder, 'meta'));
    const entries = [...journal.entries, { idx: journal.entries.length, version: '7', when: Date.now() + 86_400_000, tag: '9999_fails', breakpoints: true }];
    writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ version: '7', dialect: 'postgresql', entries }));
    for (const entry of journal.entries) writeFileSync(join(folder, `${entry.tag}.sql`), readFileSync(join('drizzle', `${entry.tag}.sql`)));
    writeFileSync(join(folder, '9999_fails.sql'), 'create table rollback_probe (id integer);\n--> statement-breakpoint\nselect 1 / 0;');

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
});
