import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appServices } from '#lib/server/app.js';
import { createUser, findUserByEmail } from '#lib/server/auth/users.js';
import { saveWorkerSettings } from '#lib/server/settings.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { ADMIN_EMAIL, outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { POST } from '../../api/stripe/events/+server.js';
import { actions, load as billing } from '../../settings/billing/+page.server.js';
import { load as finds } from '../../app/+page.server.js';
import { load as pricing } from '../../pricing/+page.server.js';
import { load } from './+page.server.js';

let app: WebApp;
let adminToken: string;
let memberToken: string;
beforeAll(async () => {
  app = await startWebApp({ STRIPE_SECRET_KEY: 'sk-not-stripes', STRIPE_WEBHOOK_SECRET: '', ANDROID_APP_URL: 'nowhere', XAI_API_KEY: 'xai-app', EXA_API_KEY: 'exa app', BRIGHT_DATA_API_KEY: 'bd-app' });
  const quiet = captureLogs().logger;
  const newUser = (email: string) => createUser(app.connection.db, quiet, { email, passwordHash: null, verified: true }, new Date());
  adminToken = await tokenFor(app.connection, (await findUserByEmail(app.connection.db, ADMIN_EMAIL)) ?? (await newUser(ADMIN_EMAIL)));
  memberToken = await tokenFor(app.connection, await newUser(uniqueEmail()));
});
afterAll(() => app.close());

const open = (token: string) => outcomeOf(async () => load((await webEvent(app.connection, '/admin/settings', { token })) as never));

describe('a hosted server without working Stripe and Android settings', () => {
  it('tells an admin which are missing or wrong, never a value', async () => {
    const outcome = await open(adminToken);
    expect(outcome).toMatchObject({ data: { mode: 'hosted' } });
    const { web } = (outcome as { data: { web: { name: string }[] } }).data;
    const named = (name: string) => web.find(group => group.name === name);
    expect(named('Stripe')).toMatchObject({ on: false, settings: [{ name: 'STRIPE_SECRET_KEY', state: 'wrong', problem: 'must be a secret or restricted key as Stripe shows it, such as sk_live_...' }, { name: 'STRIPE_WEBHOOK_SECRET', state: 'missing' }] });
    expect(named('Android app')).toMatchObject({ on: false, settings: [{ name: 'ANDROID_CERT_SHA256', state: 'missing' }, { name: 'ANDROID_APP_URL', state: 'wrong' }] });
    expect(named('xAI')).toMatchObject({ on: true });
    for (const value of ['sk-not-stripes', 'nowhere', 'xai-app', 'exa app', 'bd-app']) expect(JSON.stringify(outcome)).not.toContain(value);
  });

  it('keeps a provider with a wrong or half-set key off', () => {
    const { keys, android } = appServices();
    expect(Object.keys(keys.appKeys).toSorted()).toEqual(['perplexity', 'xai']);
    expect(android).toBeNull();
  });

  it('shows an admin the worker’s report, and where it differs', async () => {
    const { db } = app.connection;
    const recordedAt = new Date('2011-03-01T00:00:00.000Z');
    await saveWorkerSettings(db, captureLogs().logger, { mode: 'self-hosted', groups: [] }, recordedAt);
    expect(await open(adminToken)).toMatchObject({ data: { worker: { mode: 'self-hosted', groups: [], recordedAt }, mismatches: ['DEPLOYMENT_MODE: hosted for the web server, self-hosted for the worker.'] } });
  });

  it('is a missing page to a user who is not an admin', async () => {
    expect(await open(memberToken)).toEqual({ error: { status: 404, message: 'Not Found' } });
  });

  it('logs each wrong setting at startup, and sells nothing meanwhile', async () => {
    const wrong = app.logs.lines().filter(line => line.level === 50 && String(line.msg).startsWith('A setting is wrong'));
    expect(wrong.map(line => line.setting)).toEqual(expect.arrayContaining(['STRIPE_SECRET_KEY', 'ANDROID_APP_URL', 'EXA_API_KEY', 'BRIGHT_DATA_ZONE']));
    expect(await outcomeOf(async () => billing((await webEvent(app.connection, '/settings/billing', { token: memberToken })) as never))).toMatchObject({ data: { billing: { sells: false, plan: null, credits: { total: 0 } } } });
    expect(await outcomeOf(async () => finds((await webEvent(app.connection, '/app', { token: memberToken })) as never))).toMatchObject({ data: { hosted: true } });
    for (const [action, run, form] of [['buy', actions.buy, { product: 'credits_1500' }], ['manage', actions.manage, {}]] as const) {
      const event = await webEvent(app.connection, `/settings/billing?/${action}`, { method: 'POST', token: memberToken, form });
      expect(await outcomeOf(async () => run?.(event as never))).toMatchObject({ failure: { status: 404 } });
    }
    expect(await outcomeOf(async () => pricing((await webEvent(app.connection, '/pricing')) as never))).toEqual({ error: { status: 404, message: 'Not Found' } });
  });

  it('refuses an event of Stripe, and logs that its settings are why', async () => {
    const [event, logs] = [await webEvent(app.connection, '/api/stripe/events', { method: 'POST', body: '{}' }), captureLogs()];
    event.locals.log = logs.logger;
    expect(await outcomeOf(() => POST(event as never))).toEqual({ error: { status: 404, message: 'Not found' } });
    expect(logs.lines()).toEqual([expect.objectContaining({ level: 50, mode: 'hosted', msg: 'Stripe event refused: the Stripe settings are missing or wrong' })]);
  });
});
