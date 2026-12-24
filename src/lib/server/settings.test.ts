import * as fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { queries, queryRuns, settingsReports } from './db/schema.js';
import { failingServices, logProblems, mismatches, reportOn, saveWorkerSettings, WEB_GROUPS, WORKER_GROUPS, workerSettings, type GroupReport } from './settings.js';
import { appConnection } from './testing/database.js';
import { randomHash, newWorkspace } from './testing/finds.js';
import { unseen } from './testing/jobs.js';
import { captureLogs } from './testing/log-capture.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());
const quiet = () => captureLogs().logger;

const NONE = new Map<string, string>();
const named = (groups: readonly GroupReport[], name: string) => groups.find(group => group.name === name);

describe('reportOn', () => {
  it('says what is set, missing and wrong, and turns a group on only once it works', () => {
    const report = reportOn(WEB_GROUPS, 'hosted', new Set(['PERPLEXITY_API_KEY', 'XAI_API_KEY', 'BRIGHT_DATA_API_KEY', 'ANDROID_CERT_SHA256']), new Map([['XAI_API_KEY', 'has spaces'], ['BRIGHT_DATA_ZONE', 'must be set too']]));
    expect(named(report, 'Perplexity')).toEqual({ name: 'Perplexity', turnsOn: 'Main search runner, past-hour finds', on: true, settings: [{ name: 'PERPLEXITY_API_KEY', state: 'set', problem: null }] });
    expect(named(report, 'xAI')).toMatchObject({ on: false, settings: [{ state: 'wrong', problem: 'has spaces' }] });
    expect(named(report, 'Bright Data')).toMatchObject({ on: false, settings: [{ state: 'set', problem: null }, { state: 'missing', problem: 'must be set too' }] });
    expect(named(report, 'Stripe')).toMatchObject({ on: false, settings: [{ name: 'STRIPE_SECRET_KEY', state: 'missing', problem: null }, { name: 'STRIPE_WEBHOOK_SECRET', state: 'missing', problem: null }] });
    expect(named(report, 'Android app')).toMatchObject({ on: true, settings: [{ state: 'set' }, { name: 'ANDROID_APP_URL', state: 'missing' }] });
  });

  it('leaves out what only the hosted service takes on a self-hosted server, unless it is set', () => {
    expect(reportOn(WEB_GROUPS, 'self-hosted', new Set(), NONE).map(group => group.name)).toEqual(['Android app']);
    expect(reportOn(WORKER_GROUPS, 'self-hosted', new Set(['STRIPE_SECRET_KEY']), new Map([['STRIPE_SECRET_KEY', 'not here']]))).toEqual([{ name: 'Stripe', turnsOn: 'Selling the plans, and the credits that searches take', on: false, settings: [{ name: 'STRIPE_SECRET_KEY', state: 'wrong', problem: 'not here' }] }]);
  });

  it('never has a group on with a problem in it, or with its first setting missing', async () => {
    const variables = WEB_GROUPS.flatMap(group => group.variables);
    await fc.assert(
      fc.property(fc.subarray(variables), fc.subarray(variables), (filled, bad) => {
        for (const group of reportOn(WEB_GROUPS, 'hosted', new Set(filled), new Map(bad.map(name => [name, 'bad'])))) {
          const [first] = group.settings;
          expect(group.on).toBe(filled.includes(first!.name) && !group.settings.some(setting => bad.includes(setting.name)));
        }
      })
    );
  });
});

describe('logProblems', () => {
  it('logs each wrong setting at error with its reason, and warns of a hosted service without Stripe', () => {
    const logs = captureLogs();
    logProblems(logs.logger, reportOn(WEB_GROUPS, 'hosted', new Set(['XAI_API_KEY']), new Map([['XAI_API_KEY', 'has spaces']])));
    expect(logs.lines()).toMatchObject([{ level: 50, msg: 'A setting is wrong: what it turns on stays off until it is fixed', setting: 'XAI_API_KEY', state: 'wrong', problem: 'has spaces', off: 'xAI' }, { level: 40, msg: 'The hosted service sells nothing: Stripe’s settings are missing', settings: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'] }]);
  });
});

describe('the worker’s settings', () => {
  it('are none before a worker starts, and those of its last start after', async () => {
    await unseen(db, async tx => {
      await tx.delete(settingsReports);
      expect(await workerSettings(tx, quiet())).toBeNull();
      const [first, last] = [new Date('2011-01-01T00:00:00.000Z'), new Date('2011-01-02T00:00:00.000Z')];
      await saveWorkerSettings(tx, quiet(), { mode: 'self-hosted', groups: [] }, first);
      const groups = reportOn(WORKER_GROUPS, 'hosted', new Set(['STRIPE_SECRET_KEY']), NONE);
      await saveWorkerSettings(tx, quiet(), { mode: 'hosted', groups }, last);
      expect(await workerSettings(tx, quiet())).toEqual({ mode: 'hosted', groups, recordedAt: last });
    });
  });

  it('fail loudly when the report is not one this version reads', async () => {
    await unseen(db, async tx => {
      await tx.delete(settingsReports);
      await saveWorkerSettings(tx, quiet(), { mode: 'hosted', groups: [] }, new Date());
      await tx.update(settingsReports).set({ groups: [{ name: 'Stripe' }] }).where(eq(settingsReports.process, 'worker'));
      const logs = captureLogs();
      await expect(workerSettings(tx, logs.logger)).rejects.toThrow('The worker’s settings report cannot be read');
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'The worker’s settings report does not have the shape this version reads' }));
    });
  });
});

describe('mismatches', () => {
  const web = { mode: 'hosted' as const, groups: reportOn(WEB_GROUPS, 'hosted', new Set(['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'EXA_API_KEY']), NONE) };
  const worker = (...filled: string[]) => ({ mode: 'hosted' as const, groups: reportOn(WORKER_GROUPS, 'hosted', new Set(filled), NONE) });

  it('name what is on in only one of the two, and nothing the worker does not read', () => {
    expect(mismatches(web, worker('STRIPE_SECRET_KEY', 'EXA_API_KEY'))).toEqual([]);
    expect(mismatches(web, worker('EXA_API_KEY', 'XAI_API_KEY'))).toEqual(['xAI: off for the web server, on for the worker.', 'Stripe: on for the web server, off for the worker.']);
  });

  it('name another deployment mode alone, since that alone sets the rest apart', () => {
    expect(mismatches(web, { mode: 'self-hosted', groups: [] })).toEqual(['DEPLOYMENT_MODE: hosted for the web server, self-hosted for the worker.']);
  });
});

describe('failingServices', () => {
  it('names a service only while it ended a provider’s last finished run on the app’s keys, and never repeats other errors', async () => {
    await unseen(db, async tx => {
      // Later than the runs of any other test, so these are the last ones.
      const at = (hour: number) => new Date(Date.UTC(2900, 0, 1, hour));
      const query = async (provider: typeof queries.$inferSelect.provider, workspaceId: string | null, runs: [number, 'done' | 'failed' | 'started' | 'skipped', string | null][]) => {
        const [row] = await tx.insert(queries).values({ hash: randomHash(), workspaceId, provider, text: 'pool builder', exclusions: [], sites: [], frequency: '1d', coveredUntil: at(0), nextRunAt: at(0) }).returning({ id: queries.id });
        for (const [hour, status, error] of runs) await tx.insert(queryRuns).values({ queryId: row!.id, since: at(hour - 1), until: at(hour), status, error, startedAt: at(hour), finishedAt: status === 'started' ? null : at(hour) });
      };
      await query('perplexity', null, [[1, 'done', null], [3, 'failed', 'Perplexity answered 401'], [4, 'skipped', null], [5, 'started', null]]);
      await query('perplexity', null, [[2, 'done', null]]);
      await query('xai', null, [[1, 'failed', 'xAI answered 500'], [2, 'done', 'xAI found 1 post it could not read']]);
      await query('exa', (await newWorkspace(db)).id, [[1, 'failed', 'Exa answered 401']]);
      await query('mastodon', null, [[1, 'failed', 'Mastodon answered 500']]);
      await query('brave', null, [[5, 'failed', 'Claude’s answer is not a message: it is empty']]);
      await query('tavily', null, [[4, 'failed', 'Claude answered 500']]);
      await query('parallel', null, [[1, 'failed', 'Failed query: insert into "finds"']]);
      expect((await failingServices(tx, quiet())).filter(({ at: when }) => when >= at(0))).toEqual([{ name: 'Anthropic (Claude)', error: 'Claude’s answer is not a message: it is empty', at: at(5) }, { name: 'Perplexity', error: 'Perplexity answered 401', at: at(3) }]);
    });
  });
});
