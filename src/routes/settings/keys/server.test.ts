import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser, type User } from '#lib/server/auth/users.js';
import { memberships, providerKeys, workspaces } from '#lib/server/db/schema.js';
import { resolveProviderKey, saveProviderKey } from '#lib/server/providers/keys.js';
import { PROVIDER_IDS } from '#lib/server/providers/registry.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, TEST_APP_PERPLEXITY_KEY, TEST_PROVIDER_KEY_ENCRYPTION_KEY, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

type Run = (event: never) => unknown;
const run = (action: Run, event: unknown) => outcomeOf(() => action(event as never));
const SIGNED_OUT = 'A guarded route ran without a session; the auth hook did not run';
const newUser = () => createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
const workspaceIdOf = async (user: User) => (await app.connection.db.select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)))[0]!.id;
const makeLifetime = async (user: User) => app.connection.db.update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, await workspaceIdOf(user)));
const post = async (action: string, user: User | undefined, form: Record<string, string>) =>
  webEvent(app.connection, `/settings/keys?/${action}`, { method: 'POST', token: user && (await tokenFor(app.connection, user)), form });
const savedRows = async (user: User) => app.connection.db.select({ provider: providerKeys.provider }).from(providerKeys).where(eq(providerKeys.workspaceId, await workspaceIdOf(user)));
const settings = { mode: 'hosted' as const, appKeys: { perplexity: { apiKey: TEST_APP_PERPLEXITY_KEY } }, sealKey: TEST_PROVIDER_KEY_ENCRYPTION_KEY };
/** Runs an action, returning its outcome and the warnings it logged. */
const logged = async (action: Run, event: Awaited<ReturnType<typeof post>>) => {
  const logs = captureLogs();
  Object.assign(event.locals, { log: logs.logger });
  return { outcome: await run(action, event), warnings: logs.lines().filter(line => line.level === 40) };
};
const refusal = (reason: string, fields: Record<string, unknown>) => ({ level: 40, msg: 'Provider key change refused', reason, ...fields });
const pageOf = async (user: User) => run(load as Run, await webEvent(app.connection, '/settings/keys', { token: await tokenFor(app.connection, user) }));

describe('the provider keys page on a hosted plan', () => {
  it('shows every provider on the app’s keys, on only where the app has a key, with no fields to fill', async () => {
    const user = await newUser();
    const event = await webEvent(app.connection, '/settings/keys', { token: await tokenFor(app.connection, user) });
    const logs = captureLogs();
    Object.assign(event.locals, { log: logs.logger });
    const page = (await run(load as Run, event)) as { data: { plan: string; providers: { id: string; source: string; on: boolean; savedAt: string | null; fields: unknown }[] } };
    expect(page.data.plan).toBe('hosted');
    expect(page.data.providers.map(row => row.id)).toEqual(PROVIDER_IDS);
    expect(page.data.providers.filter(row => row.on).map(row => row.id)).toEqual(['perplexity']);
    expect(page.data.providers.every(row => row.source === 'app' && row.savedAt === null)).toBe(true);
    expect(page.data.providers.find(row => row.id === 'brightdata')).toMatchObject({ name: 'Bright Data', unlocks: 'Google results, past hour', fields: [{ id: 'apiKey', label: 'API key' }, { id: 'zone', label: 'SERP API zone name' }] });
    expect(JSON.stringify(page)).not.toContain(TEST_APP_PERPLEXITY_KEY);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Provider keys shown', userId: user.id, plan: 'hosted' }));
  });

  it('refuses to save a key, since the plan runs on the app’s', async () => {
    const user = await newUser();
    const { outcome, warnings } = await logged(actions.save as Run, await post('save', user, { provider: 'brave', apiKey: 'brave-own' }));
    expect(outcome).toEqual({
      failure: { status: 409, data: { errors: { form: 'Brave runs on ClientSearch’s own key on your plan, so there is no key to save.' }, values: { provider: 'brave' } } }
    });
    expect(warnings).toMatchObject([refusal('the plan runs on the app’s key', { userId: user.id, workspaceId: await workspaceIdOf(user), provider: 'brave' })]);
    expect(await savedRows(user)).toEqual([]);
  });

  it('still removes a key the workspace saved before, which the plan does not use', async () => {
    const user = await newUser();
    await saveProviderKey(app.connection.db, captureLogs().logger, TEST_PROVIDER_KEY_ENCRYPTION_KEY, await workspaceIdOf(user), 'brave', { apiKey: 'brave-old' }, new Date());
    expect(await run(actions.remove as Run, await post('remove', user, { provider: 'brave' }))).toEqual({ data: { removed: 'brave' } });
    expect(await savedRows(user)).toEqual([]);
  });
});

describe('the provider keys page on the lifetime plan', () => {
  it('saves a key, never shows it again, and the workspace’s calls then use it', async () => {
    const user = await newUser();
    await makeLifetime(user);
    const event = await post('save', user, { provider: 'brightdata', apiKey: '  bd-own-key  ', zone: 'serp_api1' });
    const logs = captureLogs();
    Object.assign(event.locals, { log: logs.logger });
    expect(await run(actions.save as Run, event)).toEqual({ data: { saved: 'brightdata' } });
    expect(JSON.stringify(logs.lines())).not.toContain('bd-own-key');
    const page = (await pageOf(user)) as { data: { plan: string; providers: { id: string; source: string; on: boolean; savedAt: string | null }[] } };
    expect(page.data.plan).toBe('lifetime');
    expect(page.data.providers.find(row => row.id === 'brightdata')).toMatchObject({ source: 'workspace', on: true, savedAt: expect.any(String) });
    expect(page.data.providers.find(row => row.id === 'perplexity')).toMatchObject({ source: 'workspace', on: false, savedAt: null });
    expect(page.data.providers.find(row => row.id === 'telegram')).toMatchObject({ source: 'app', on: false });
    expect(JSON.stringify(page)).not.toContain('bd-own-key');
    expect(await resolveProviderKey(app.connection.db, captureLogs().logger, settings, await workspaceIdOf(user), 'brightdata')).toEqual({ source: 'workspace', credentials: { apiKey: 'bd-own-key', zone: 'serp_api1' } });
  });

  it('shows a saved key that no longer opens as off and unreadable, so the owner saves it again', async () => {
    const user = await newUser();
    await makeLifetime(user);
    await saveProviderKey(app.connection.db, captureLogs().logger, randomBytes(32), await workspaceIdOf(user), 'gemini', { apiKey: 'gemini-old' }, new Date());
    const page = (await pageOf(user)) as { data: { providers: { id: string; on: boolean; unreadable: boolean }[] } };
    expect(page.data.providers.find(row => row.id === 'gemini')).toMatchObject({ on: false, unreadable: true });
    expect(page.data.providers.filter(row => row.unreadable).map(row => row.id)).toEqual(['gemini']);
  });

  it('refuses a missing or spaced value without echoing any secret, and an unknown provider', async () => {
    const user = await newUser();
    await makeLifetime(user);
    const spaced = await logged(actions.save as Run, await post('save', user, { provider: 'dataforseo', login: 'me@example.com', password: 'two words' }));
    expect(spaced.outcome).toEqual({
      failure: { status: 400, data: { errors: { password: 'Enter the API password with no spaces, as DataForSEO shows it.' }, values: { provider: 'dataforseo' } } }
    });
    expect(spaced.warnings).toMatchObject([refusal('values do not fit the provider', { userId: user.id, workspaceId: await workspaceIdOf(user), provider: 'dataforseo', fields: ['password'] })]);
    expect(JSON.stringify(spaced.warnings)).not.toContain('two words');
    expect(await run(actions.save as Run, await post('save', user, { provider: 'dataforseo', password: 'secret' }))).toEqual({
      failure: { status: 400, data: { errors: { login: 'Enter the API login with no spaces, as DataForSEO shows it.' }, values: { provider: 'dataforseo' } } }
    });
    for (const provider of ['', 'google', 'PERPLEXITY']) {
      const unknown = await logged(actions.save as Run, await post('save', user, { provider, apiKey: 'x' }));
      expect(unknown.outcome).toEqual({ failure: { status: 400, data: { errors: { provider: 'Choose a provider.' }, values: { provider } } } });
      expect(unknown.warnings).toMatchObject([refusal('no such provider', { userId: user.id })]);
      expect(await run(actions.remove as Run, await post('remove', user, { provider }))).toEqual({ failure: { status: 400, data: { errors: { provider: 'Choose a provider.' }, values: { provider } } } });
    }
    expect(await savedRows(user)).toEqual([]);
  });

  it('refuses a Telegram bot token, which stays the app’s on the hosted service', async () => {
    const user = await newUser();
    await makeLifetime(user);
    expect(await run(actions.save as Run, await post('save', user, { provider: 'telegram', botToken: '1:abc' }))).toMatchObject({ failure: { status: 409, data: { errors: { form: 'Telegram runs on ClientSearch’s own key on your plan, so there is no key to save.' } } } });
    expect(await savedRows(user)).toEqual([]);
  });

  it('removes a saved key, turning its source off, and says when none was saved', async () => {
    const user = await newUser();
    await makeLifetime(user);
    await run(actions.save as Run, await post('save', user, { provider: 'exa', apiKey: 'exa-own' }));
    expect(await run(actions.remove as Run, await post('remove', user, { provider: 'exa' }))).toEqual({ data: { removed: 'exa' } });
    expect(await savedRows(user)).toEqual([]);
    const none = await logged(actions.remove as Run, await post('remove', user, { provider: 'exa' }));
    expect(none.outcome).toEqual({ failure: { status: 404, data: { errors: { form: 'No Exa key is saved.' }, values: { provider: 'exa' } } } });
    expect(none.warnings).toMatchObject([refusal('no key saved', { userId: user.id, workspaceId: await workspaceIdOf(user), provider: 'exa' })]);
  });
});

describe('who may change provider keys', () => {
  it('refuses a signed-out visitor', async () => {
    await expect(run(load as Run, await webEvent(app.connection, '/settings/keys'))).rejects.toThrow(SIGNED_OUT);
    await expect(run(actions.save as Run, await post('save', undefined, { provider: 'brave', apiKey: 'x' }))).rejects.toThrow(SIGNED_OUT);
    await expect(run(actions.remove as Run, await post('remove', undefined, { provider: 'brave' }))).rejects.toThrow(SIGNED_OUT);
  });

  it('lets only the owner change them: a member of the workspace can neither see nor change its keys', async () => {
    const [owner, member] = [await newUser(), await newUser()];
    await makeLifetime(owner);
    const shared = await workspaceIdOf(owner);
    await app.connection.db.delete(memberships).where(eq(memberships.userId, member.id));
    await app.connection.db.insert(memberships).values({ workspaceId: shared, userId: member.id, role: 'member' });
    await run(actions.save as Run, await post('save', owner, { provider: 'xai', apiKey: 'xai-owner' }));
    expect(await pageOf(member)).toEqual({ data: { plan: null, providers: [] } });
    const refused = { failure: { status: 403, data: { errors: { form: 'Only the workspace’s owner can change its provider keys.' }, values: { provider: 'xai' } } } };
    const notOwner = await logged(actions.save as Run, await post('save', member, { provider: 'xai', apiKey: 'xai-member' }));
    expect(notOwner.outcome).toEqual(refused);
    expect(notOwner.warnings).toMatchObject([refusal('not the owner of a workspace', { userId: member.id, provider: 'xai' })]);
    expect(await run(actions.remove as Run, await post('remove', member, { provider: 'xai' }))).toEqual(refused);
    expect(await resolveProviderKey(app.connection.db, captureLogs().logger, settings, shared, 'xai')).toEqual({ source: 'workspace', credentials: { apiKey: 'xai-owner' } });
  });

  it('acts only on the user’s own workspace, whatever the form says', async () => {
    const [user, other] = [await newUser(), await newUser()];
    await Promise.all([makeLifetime(user), makeLifetime(other)]);
    await run(actions.save as Run, await post('save', other, { provider: 'tavily', apiKey: 'tvly-other' }));
    expect(await run(actions.remove as Run, await post('remove', user, { provider: 'tavily', workspace: await workspaceIdOf(other) }))).toMatchObject({ failure: { status: 404 } });
    expect(await savedRows(other)).toEqual([{ provider: 'tavily' }]);
    expect(await run(actions.save as Run, await post('save', user, { provider: 'tavily', apiKey: 'tvly-mine', workspace: randomUUID() }))).toEqual({ data: { saved: 'tavily' } });
    expect(await resolveProviderKey(app.connection.db, captureLogs().logger, settings, await workspaceIdOf(other), 'tavily')).toEqual({ source: 'workspace', credentials: { apiKey: 'tvly-other' } });
  });
});
