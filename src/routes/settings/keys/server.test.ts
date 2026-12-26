import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeModelRefused, ClaudeTooSlow } from '#lib/server/ai/claude.js';
import { createUser, type User } from '#lib/server/auth/users.js';
import { claudeProblem } from '#lib/server/claude-requests.js';
import { memberships, providerKeys, workspaces } from '#lib/server/db/schema.js';
import { resolveProviderKey, saveProviderKey } from '#lib/server/providers/keys.js';
import { PROVIDER_IDS } from '#lib/server/providers/registry.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from '#lib/server/testing/claude-stand-in.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '#lib/server/testing/search-stand-in.js';
import { outcomeOf, startWebApp, TEST_APP_PERPLEXITY_KEY, TEST_PROVIDER_KEY_ENCRYPTION_KEY, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
let claude: SearchStandIn;
beforeAll(async () => {
  claude = await startSearchStandIn();
  app = await startWebApp({}, { claude: claude.origin });
});
afterAll(async () => {
  await app.close();
  await claude.close();
});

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
    expect(await pageOf(member)).toEqual({ data: { plan: null, claude: null, providers: [] } });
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

describe('Claude’s models, on the provider keys page', () => {
  const standard = { reading: { model: 'claude-haiku-5-5', effort: 'low' }, writing: { model: 'claude-sonnet-5-6', effort: 'low' } };
  const typed = { readingModel: 'claude-sonnet-5-6', readingEffort: 'medium', writingModel: 'claude-haiku-5-5', writingEffort: 'high' };
  const picked = { reading: { model: 'claude-sonnet-5-6', effort: 'medium' }, writing: { model: 'claude-haiku-5-5', effort: 'high' } };
  const chosen = async (user: User) => {
    const { claude } = ((await pageOf(user)) as { data: { claude: typeof standard | null } }).data;
    return claude && { reading: claude.reading, writing: claude.writing };
  };
  /** An owner on the lifetime plan with a Claude key saved. */
  const newOwner = async () => {
    const user = await newUser();
    await makeLifetime(user);
    await saveProviderKey(app.connection.db, captureLogs().logger, TEST_PROVIDER_KEY_ENCRYPTION_KEY, await workspaceIdOf(user), 'anthropic', { apiKey: `claude-${user.id}` }, new Date());
    return user;
  };
  beforeEach(() => claude.respond(MESSAGES_PATH, () => claudeAnswer({ ready: true })));
  const save = async (user: User | undefined, form: Record<string, string>) => logged(actions.models as Run, await post('models', user, form));

  it('are the standard ones until the owner picks, and then what they picked, for their own workspace only', async () => {
    const [user, other] = [await newOwner(), await newOwner()];
    expect(await chosen(user)).toEqual(standard);
    const before = claude.received().length;
    expect((await save(user, { ...typed, workspaceId: await workspaceIdOf(other) })).outcome).toEqual({ data: { models: true } });
    expect([await chosen(user), await chosen(other)]).toEqual([picked, standard]);
    const tried = claude.received().slice(before);
    expect(tried.map(call => claudeRequest(call).model)).toEqual([typed.writingModel, typed.readingModel]);
    expect(tried.map(call => call.headers.authorization)).toEqual(Array(2).fill(`Bearer claude-${user.id}`));
    expect(tried.map(call => claudeRequest(call).output_config.effort)).toEqual([typed.writingEffort, typed.readingEffort]);
    // The same pick for both is tried once, and one model at two efforts at each.
    const triesOf = async (form: typeof typed) => {
      const start = claude.received().length;
      await save(user, form);
      return claude.received().slice(start).map(call => claudeRequest(call).output_config.effort);
    };
    expect(await triesOf({ ...typed, writingModel: typed.readingModel, writingEffort: typed.readingEffort })).toEqual(['medium']);
    expect(await triesOf({ ...typed, writingModel: typed.readingModel })).toEqual(['high', 'medium']);
  });

  const refusing = (status: number) => ({ status, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: status === 404 ? 'not_found_error' : 'some_error', message: 'No' } } });
  it.each([
    ['whose account has no such model', 404, 400, { writingModel: 'Claude Haiku 5.5 did not answer on your Claude key. Pick another model.' }],
    ['that may not be used with it', 400, 400, { writingModel: 'Claude Haiku 5.5 did not answer on your Claude key. Pick another model.' }],
    ['that does not work', 401, 409, { form: 'Your Claude key does not work. Save it again in Provider keys.' }],
    ['while Claude is down', 529, 503, { form: 'Claude is busy or down. Try again in a minute.' }]
  ])('are not saved on a key %s, and what was picked stays in the form', async (_what, answered, status, errors) => {
    const user = await newOwner();
    claude.respond(MESSAGES_PATH, request => (claudeRequest(request).model === typed.writingModel ? refusing(answered) : claudeAnswer({ ready: true })));
    expect((await save(user, typed)).outcome).toEqual({ failure: { status, data: { errors, values: typed } } });
    expect(await chosen(user)).toEqual(standard);
  });

  it('wait for a Claude key', async () => {
    const user = await newUser();
    await makeLifetime(user);
    expect((await save(user, typed)).outcome).toMatchObject({ failure: { status: 409, data: { errors: { form: 'Save your Claude key in Provider keys first.' } } } });
    expect(await chosen(user)).toEqual(standard);
  });

  it('keep any model and effort offered, for each kind of work, and nothing else', async () => {
    const user = await newOwner();
    const choice = fc.record({ model: fc.constantFrom('claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-2'), effort: fc.constantFrom('low', 'medium', 'high') });
    const form = (reading: { model: string; effort: string }, writing: { model: string; effort: string }) => ({ readingModel: reading.model, readingEffort: reading.effort, writingModel: writing.model, writingEffort: writing.effort });
    await fc.assert(
      fc.asyncProperty(choice, choice, fc.constantFrom('readingModel', 'readingEffort', 'writingModel', 'writingEffort'), fc.constantFrom('', 'xhigh', 'claude-opus-4-1', 'toString'), async (reading, writing, field, wrong) => {
        expect((await save(user, form(reading, writing))).outcome).toEqual({ data: { models: true } });
        expect((await save(user, { ...form(writing, reading), [field]: wrong })).outcome).toMatchObject({ failure: { status: 400, data: { errors: { [field]: expect.any(String) } } } });
        expect(await chosen(user)).toEqual({ reading, writing });
      }),
      { numRuns: 15 }
    );
  });

  it('are not for a hosted plan to pick, whose AI runs on the app’s key', async () => {
    const user = await newUser();
    expect(await chosen(user)).toBeNull();
    const { outcome, warnings } = await save(user, typed);
    expect(outcome).toEqual({ failure: { status: 409, data: { errors: { form: 'Claude runs on ClientSearch’s own key on your plan, so there is no model to pick.' }, values: {} } } });
    expect(warnings).toMatchObject([refusal('the plan runs on the app’s key', { userId: user.id, workspaceId: await workspaceIdOf(user) })]);
    await makeLifetime(user);
    expect(await chosen(user)).toEqual(standard);
  });

  it.each([
    ['a model', 'readingModel', 'gpt-5', 'Pick a model from the list.'],
    ['an effort', 'writingEffort', 'max', 'Pick an effort from the list.']
  ])('refuse %s that is not offered, and change nothing', async (_what, field, value, message) => {
    const user = await newOwner();
    const { outcome } = await save(user, { ...typed, [field]: value });
    expect(outcome).toMatchObject({ failure: { status: 400, data: { errors: { [field]: message } } } });
    expect(await chosen(user)).toEqual(standard);
  });

  it('are not for a member who owns no workspace, or a visitor, to pick', async () => {
    const member = await newUser();
    await app.connection.db.update(memberships).set({ role: 'member' }).where(eq(memberships.userId, member.id));
    expect((await save(member, typed)).outcome).toMatchObject({ failure: { status: 403, data: { errors: { form: 'Only the workspace’s owner can pick its models.' } } } });
    await expect(run(actions.models as Run, await post('models', undefined, typed))).rejects.toThrow(SIGNED_OUT);
  });

  it('are what an owner is told to change when their pick is too slow or gone from their account, and nobody on the app’s key is', () => {
    const { logger } = captureLogs();
    const workspace = { id: randomUUID(), name: 'Pools', lifetime: true, previewed: false, stealth: false, searchLanguage: 'en' as const };
    const [slow, gone] = [new ClaudeTooSlow('slow'), new ClaudeModelRefused('gone')];
    expect(claudeProblem(logger, slow, workspace, 'Try again.')).toEqual({ status: 503, message: 'Claude took too long. Try again. A lower effort or a lighter model, picked in Provider keys, answers sooner.' });
    expect(claudeProblem(logger, gone, workspace, 'Try again.')).toEqual({ status: 409, message: 'Your Claude account does not have the model you picked. Pick another in Provider keys.' });
    expect(claudeProblem(logger, slow, { ...workspace, lifetime: false }, 'Try again.')).toEqual({ status: 503, message: 'Claude is busy or down. Try again.' });
    expect(() => claudeProblem(logger, gone, { ...workspace, lifetime: false }, 'Try again.')).toThrow(gone);
  });
});
