import { randomBytes, randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUser, type User } from '#lib/server/auth/users.js';
import { saveBusiness } from '#lib/server/business.js';
import { single } from '#lib/server/db/rows.js';
import { clients, creditEntries, memberships, notifications, queries, searchQueries, searches, workspaceFinds, workspaces } from '#lib/server/db/schema.js';
import { saveProviderKey } from '#lib/server/providers/keys.js';
import type { ProviderId } from '#lib/server/providers/registry.js';
import { SITE_IDS } from '#lib/search/sites.js';
import type { Builder, SearchValues } from '#lib/server/search-builder.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { answerScores, claudeAnswer, claudeRequest, MESSAGES_PATH, PLAIN_SCORE } from '#lib/server/testing/claude-stand-in.js';
import { joinAt } from '#lib/server/testing/communities.js';
import { givePlan, newWorkspaceFind, randomWord } from '#lib/server/testing/finds.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '#lib/server/testing/search-stand-in.js';
import { outcomeOf, startWebApp, TEST_PROVIDER_KEY_ENCRYPTION_KEY, tokenFor, webEvent, type Outcome, type WebApp } from '#lib/server/testing/web.js';
import { actions as listActions, load as loadList } from './+page.server.js';
import { actions as editActions, load as loadEdit } from './[id]/+page.server.js';
import { actions as newActions, load as loadNew } from './new/+page.server.js';

let app: WebApp;
let claude: SearchStandIn;
let providers: SearchStandIn;
beforeAll(async () => {
  // The runner's tests dispatch every search due by the 2390s, so these are saved after them.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2450-01-01T00:00:00.000Z') });
  claude = await startSearchStandIn();
  providers = await startSearchStandIn();
  app = await startWebApp({ BRAVE_API_KEY: 'brave-app', XAI_API_KEY: 'xai-app', ANTHROPIC_API_KEY: 'claude-app' }, { claude: claude.origin, search: providers.endpoints });
});
afterAll(async () => {
  await app.close();
  await claude.close();
  await providers.close();
  vi.useRealTimers();
});

const NOT_FOUND = { error: { status: 404, message: 'Not Found' } };
const SIGNED_OUT = 'A guarded route ran without a session; the auth hook did not run';
const TO_LIST = { redirect: { status: 303, location: '/app/searches' } };

const db = () => app.connection.db;
const newUser = () => createUser(db(), captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
const workspaceIdOf = async (user: User) => (await db().select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)))[0]!.id;
const saveKey = async (user: User, provider: ProviderId, apiKey = 'own-key') => saveProviderKey(db(), captureLogs().logger, TEST_PROVIDER_KEY_ENCRYPTION_KEY, await workspaceIdOf(user), provider, { apiKey }, new Date());
/** A user whose workspace runs on its own keys. */
const lifetimeUser = async (...providers: ProviderId[]) => {
  const user = await newUser();
  await db().update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, await workspaceIdOf(user)));
  for (const provider of providers) await saveKey(user, provider);
  return user;
};
/** A user who belongs only to another's workspace. */
const memberOf = async (owner: User) => {
  const member = await newUser();
  await db().delete(memberships).where(eq(memberships.userId, member.id));
  await db().insert(memberships).values({ workspaceId: await workspaceIdOf(owner), userId: member.id, role: 'member' });
  return member;
};

const fields = (overrides: Partial<SearchValues> = {}): SearchValues => ({ name: 'Pools', language: 'en', sells: 'service', offer: 'Custom pools in Austin', audience: 'Homeowners', painPoints: 'no builder calls back', charges: 'job', minBudgets: '', phrases: `need a pool ${randomWord()}\npool builder ${randomWord()}`, rotates: false, exclusions: 'for hire', sites: ['reddit', 'forums'], subreddits: '', providers: ['perplexity'], lookBack: '3d', frequency: '1h', minScore: '80', emailFrequency: '', emailHour: '9', emailWeekday: '1', emailTimeZone: '', notify: false, client: '', examples: '[]', ...overrides });
/** The fields as a browser sends them: a checkbox only when it is ticked. */
const pairs = (values: SearchValues): [string, string][] => Object.entries(values).flatMap(([name, value]) => (Array.isArray(value) ? value.map((each): [string, string] => [name, each]) : typeof value === 'boolean' ? (value ? [[name, 'on'] as [string, string]] : []) : [[name, value] as [string, string]]));
const storedSearches = async (user: User) => db().select().from(searches).where(eq(searches.workspaceId, await workspaceIdOf(user))).orderBy(asc(searches.createdAt));

type Handler = (event: never) => unknown;
interface Asked {
  id?: string;
  form?: Record<string, string> | [string, string][];
  logs?: ReturnType<typeof captureLogs>;
}
/** Runs a load or an action of a searches page as the user, or signed out. */
async function ask(handler: unknown, user: User | undefined, { id, form, logs }: Asked = {}): Promise<Outcome> {
  const event = await webEvent(app.connection, '/app/searches', { method: form ? 'POST' : 'GET', token: user && (await tokenFor(app.connection, user)), form });
  if (logs) Object.assign(event.locals, { log: logs.logger });
  if (id !== undefined) Object.assign(event, { params: { id } });
  return outcomeOf(() => (handler as Handler)(event as never));
}
const builderIn = (outcome: Outcome) => (outcome as { data: { builder: Builder } }).data.builder;
const listOf = async (user: User) => (((await ask(loadList, user)) as { data: { searches: { id: string; slowed: string | null }[] } }).data.searches);
const draftPains = (user: User, values: SearchValues, logs?: ReturnType<typeof captureLogs>) => ask(newActions.painPoints, user, { form: pairs(values), logs });
const draft = (user: User, values: SearchValues, logs?: ReturnType<typeof captureLogs>) => ask(newActions.draft, user, { form: pairs(values), logs });
/** Saves a search through the page and returns its row. */
async function saved(user: User, values = fields()) {
  expect(await ask(newActions.save, user, { form: pairs(values) })).toEqual(TO_LIST);
  return (await storedSearches(user)).at(-1)!;
}

describe('what the list says about credits', () => {
  it('is that every search waits without a plan or credits, that only paid ones wait on a plan with none left, and nothing otherwise', async () => {
    const user = await newUser();
    const workspaceId = await workspaceIdOf(user);
    const waitOf = async (of: User) => ((await ask(loadList, of)) as { data: { wait: string } }).data.wait;
    expect(await waitOf(user)).toBe('every');
    await givePlan(db(), workspaceId);
    expect(await waitOf(user)).toBe('paid');
    await db().insert(creditEntries).values({ workspaceId, amount: 1, reason: 'test grant' });
    expect(await waitOf(user)).toBe('none');
    expect(await waitOf(await lifetimeUser())).toBe('none');
  });
});

describe('what the list says about keys', () => {
  it('names the keys each search of a workspace on its own keys waits for, and none on the app’s', async () => {
    const own = await lifetimeUser('brave');
    const hosted = await newUser();
    const keyless = async (user: User) => ((await ask(loadList, user)) as { data: { searches: { keyless: string[] }[] } }).data.searches.map(search => search.keyless);
    for (const user of [own, hosted]) {
      const saved = { workspaceId: await workspaceIdOf(user), name: 'Pools', phrases: ['pool'], exclusions: [], lookBack: '24h' as const, frequency: '1d' as const, pausedAt: new Date() };
      await db().insert(searches).values([{ ...saved, routes: [{ provider: 'brave', sites: ['reddit' as const] }] }, { ...saved, routes: [{ provider: 'perplexity', sites: ['reddit' as const] }] }]);
    }
    expect((await keyless(own)).sort()).toEqual([['Anthropic (Claude)'], ['Perplexity', 'Anthropic (Claude)']]);
    await saveKey(own, 'anthropic');
    expect((await keyless(own)).sort()).toEqual([[], ['Perplexity']]);
    expect(await keyless(hosted)).toEqual([[], []]);
  });
});

describe('building a new search', () => {
  it('starts on the first engine that is on, with the ones that are off marked, and counts the credits other running searches take', async () => {
    const user = await newUser();
    const running = await saved(user);
    const paused = await saved(user);
    await ask(listActions.pause, user, { form: { search: paused.id } });
    const builder = builderIn(await ask(loadNew, user));
    expect(builder.values).toEqual({ name: '', language: 'en', sells: 'service', offer: '', audience: '', painPoints: '', charges: 'job', minBudgets: '', phrases: '', rotates: false, exclusions: '', sites: SITE_IDS.filter(id => id !== 'web'), subreddits: '', providers: ['perplexity'], lookBack: '7d', frequency: '1d', minScore: '30', emailFrequency: '', emailHour: '9', emailWeekday: '1', emailTimeZone: '', notify: true, client: '', examples: '[]' });
    expect(builder.providers.filter(provider => provider.on).map(provider => provider.id).sort()).toEqual(['brave', 'perplexity', 'xai']);
    expect(builder.providers.find(provider => provider.id === 'brave')).toMatchObject({ name: 'Brave', perCall: 5, perOpenCall: 5, perPost: 0, sitesPerCall: 1 });
    // Two phrases in two calls each, for Reddit and the forums, once an hour, for the one search that is not paused.
    expect(builder).toMatchObject({ saved: false, claudeOn: true, takesCredits: true, others: { credits: 2_880, perPost: 0 }, canPreview: true, mostMarks: 20 });
    // Every platform has its box, or an edit would drop it from a search that has it.
    expect(builder.siteGroups.flatMap(group => group.sites.map(site => site.id)).sort()).toEqual([...SITE_IDS].sort());
    expect(builderIn(await ask(loadEdit, user, { id: running.id }))).toMatchObject({ saved: true, others: { credits: 0 } });
  });

  it('shows a workspace on its own keys which engines it has keys for, and no credits', async () => {
    const user = await lifetimeUser('tavily', 'anthropic');
    await saved(user, fields({ providers: ['tavily'] }));
    const builder = builderIn(await ask(loadNew, user));
    expect(builder.providers.filter(provider => provider.on).map(provider => provider.id)).toEqual(['tavily']);
    expect(builder).toMatchObject({ values: { providers: ['tavily'] }, claudeOn: true, takesCredits: false, others: { credits: 0, perPost: 0 }, canPreview: true });
    expect(builderIn(await ask(loadNew, await lifetimeUser()))).toMatchObject({ values: { providers: [], sites: [] }, claudeOn: false });
  });

  it('offers the free platforms on every plan and whatever keys there are', async () => {
    for (const user of [await newUser(), await lifetimeUser(), await lifetimeUser('tavily', 'anthropic')])
      expect(builderIn(await ask(loadNew, user)).freePlatforms.toSorted()).toEqual(['Bluesky', 'Hacker News', 'Mastodon']);
  });

  it('saves a search of the free platforms alone for a workspace with no search engine, and an edit adds and clears one', async () => {
    const user = await lifetimeUser('anthropic');
    const { values } = builderIn(await ask(loadNew, user));
    const { sites, providers } = values;
    const free = fields({ sites, providers, rotates: true });
    const row = await saved(user, free);
    const asked = async () => (await db().select({ provider: queries.provider }).from(searchQueries).innerJoin(queries, eq(queries.id, searchQueries.queryId)).where(eq(searchQueries.searchId, row.id))).map(({ provider }) => provider).sort();
    const freeQueries = ['bluesky', 'bluesky', 'hackernews', 'hackernews', 'mastodon', 'mastodon'];
    expect(row.routes).toEqual([]);
    expect(await asked()).toEqual(freeQueries);
    expect(await listOf(user)).toMatchObject([{ freeOnly: true, rotates: false, keyless: [] }]);
    expect(builderIn(await ask(loadEdit, user, { id: row.id })).values).toMatchObject({ sites: [], providers: [], rotates: true });
    await saveKey(user, 'tavily');
    const edit = async (changed: SearchValues) => expect(await ask(editActions.save, user, { id: row.id, form: pairs(changed) })).toEqual(TO_LIST);
    await edit({ ...free, sites: ['reddit'], providers: ['tavily'] });
    expect(await asked()).toEqual([...freeQueries, 'tavily', 'tavily']);
    expect(await listOf(user)).toMatchObject([{ freeOnly: false, rotates: true }]);
    await edit(free);
    expect(await asked()).toEqual(freeQueries);
  });

  it('starts in the language of the workspace’s settings, while a saved search keeps its own', async () => {
    const user = await newUser();
    const row = await saved(user, fields({ language: 'es' }));
    await db().update(workspaces).set({ searchLanguage: 'pt' }).where(eq(workspaces.id, await workspaceIdOf(user)));
    expect(builderIn(await ask(loadNew, user))).toMatchObject({ values: { language: 'pt' }, languages: [{ id: 'en', label: 'English' }, { id: 'es', label: 'Spanish' }, { id: 'pt', label: 'Portuguese' }] });
    expect(builderIn(await ask(loadEdit, user, { id: row.id })).values.language).toBe('es');
  });

  it('starts on the platforms its engine searches when that one searches only some', async () => {
    const user = await lifetimeUser('xai', 'anthropic');
    const { values } = builderIn(await ask(loadNew, user));
    expect(values).toMatchObject({ providers: ['xai'], sites: ['x'] });
    expect(await saved(user, { ...values, ...fields({ sites: values.sites, providers: values.providers }) })).toMatchObject({ routes: [{ provider: 'xai', sites: ['x'] }] });
  });

  it('saves the search in the user’s workspace as it was filled in, and goes to the list', async () => {
    const user = await newUser();
    const values = fields({ name: ' Pools ', sites: ['reddit', 'x'], providers: ['perplexity', 'xai'] });
    const row = await saved(user, values);
    expect(row).toMatchObject({ name: 'Pools', offer: 'Custom pools in Austin', phrases: values.phrases.split('\n'), exclusions: ['for hire'], routes: [{ provider: 'perplexity', sites: ['reddit'] }, { provider: 'xai', sites: ['x'] }], lookBack: '3d', frequency: '1h', minScore: 80, pausedAt: null });
  });

  it('saves how it charges and its smallest budgets, and shows them again as they may be typed', async () => {
    const user = await newUser();
    const row = await saved(user, fields({ charges: 'free_build', minBudgets: '100/month\n$1000 a Project' }));
    expect(row).toMatchObject({ charges: 'free_build', minBudgets: [{ amount: 100, unit: 'month' }, { amount: 1000, unit: 'project' }] });
    expect(builderIn(await ask(loadEdit, user, { id: row.id })).values).toMatchObject({ charges: 'free_build', minBudgets: '$100 per month\n$1,000 per project' });
    // A search saved before there were smallest budgets.
    await db().update(searches).set({ minBudgets: null }).where(eq(searches.id, row.id));
    expect(builderIn(await ask(loadEdit, user, { id: row.id })).values).toMatchObject({ charges: 'free_build', minBudgets: '' });
  });

  it('saves its subreddits, shows them again, and counts a search more for each, and an edit that clears Reddit drops them', async () => {
    const user = await newUser();
    const phrases = `need a pool ${randomWord()}`;
    const row = await saved(user, fields({ phrases, subreddits: 'r/LocalSEO\nsmallbusiness' }));
    expect(row.subreddits).toEqual(['localseo', 'smallbusiness']);
    expect(builderIn(await ask(loadEdit, user, { id: row.id })).values.subreddits).toBe('r/localseo\nr/smallbusiness');
    const listed = async () => single((await listOf(user)) as unknown as { estimate: { credits: number } }[]).estimate.credits;
    // An hourly phrase: a call for Reddit, one for the forums and one for each subreddit.
    expect(await listed()).toBe(720 * 4);
    expect(await ask(editActions.save, user, { id: row.id, form: pairs(fields({ phrases, sites: ['forums'], subreddits: '' })) })).toEqual(TO_LIST);
    expect(single(await storedSearches(user)).subreddits).toEqual([]);
    expect(await listed()).toBe(720);
  });

  it('saves whether its phrases rotate, shows it again, and tells of it in the list with what one phrase a run takes', async () => {
    const user = await newUser();
    const row = await saved(user, fields({ rotates: true }));
    expect(row.rotates).toBe(true);
    expect(builderIn(await ask(loadEdit, user, { id: row.id })).values.rotates).toBe(true);
    const listed = async () => ((await ask(loadList, user)) as { data: { searches: { rotates: boolean; estimate: { credits: number } }[] } }).data.searches;
    const rotating = single(await listed());
    await ask(editActions.save, user, { id: row.id, form: pairs(fields({ phrases: row.phrases.join('\n') })) });
    const every = single(await listed());
    expect([rotating.rotates, every.rotates]).toEqual([true, false]);
    expect(every.estimate.credits).toBe(rotating.estimate.credits * 2);
  });

  it('refuses bad fields, logging their names but not what was typed, and saves nothing', async () => {
    const user = await newUser();
    const values = fields({ name: '', minScore: 'secret score' });
    const logs = captureLogs();
    expect(await ask(newActions.save, user, { form: pairs(values), logs })).toEqual({ failure: { status: 400, data: { errors: { name: 'Name this search.', minScore: 'Use a whole number from 0 to 100.' }, values } } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Search refused: some fields are not valid', action: 'save', workspaceId: await workspaceIdOf(user), fields: ['name', 'minScore'] }));
    expect(logs.raw()).not.toContain('secret score');
    expect(await storedSearches(user)).toEqual([]);
  });

  it('says which keys are missing, to save on the workspace’s own plan and to wait for on the app’s', async () => {
    const own = await lifetimeUser('tavily');
    const refused = async (user: User, values: SearchValues, message: string) => {
      expect(await ask(newActions.save, user, { form: pairs(values) })).toEqual({ failure: { status: 409, data: { errors: { form: message }, values } } });
      expect(await storedSearches(user)).toEqual([]);
    };
    await refused(own, fields({ providers: ['tavily'] }), 'Save your Anthropic (Claude) key in Provider keys first.');
    await refused(own, fields({ providers: ['brave'] }), 'Save your Brave and Anthropic (Claude) keys in Provider keys first.');
    await refused(await lifetimeUser(), fields({ sites: [], providers: [] }), 'Save your Anthropic (Claude) key in Provider keys first.');
    await refused(await newUser(), fields({ providers: ['tavily'] }), 'Tavily is not available yet.');
    await refused(await newUser(), fields({ providers: ['tavily', 'exa'] }), 'Tavily and Exa are not available yet.');
  });
});

describe('drafting pain points', () => {
  const painPoints = ['no builder calls back', 'prices keep changing', 'the garden stays a mess'];

  it('fills them from the offer and its audience, leaving the other fields as typed, and saves nothing', async () => {
    const user = await newUser();
    const values = fields({ name: '', painPoints: '', phrases: '', sites: [] });
    claude.answer(MESSAGES_PATH, claudeAnswer({ painPoints }));
    expect(await draftPains(user, values)).toEqual({ data: { drafted: 'pain points', values: { ...values, painPoints: painPoints.join('\n') } } });
    expect(claude.received().slice(-1).map(call => claudeRequest(call).input)).toEqual([{ offer: 'Custom pools in Austin', audience: 'Homeowners' }]);
    expect(await storedSearches(user)).toEqual([]);
  });

  it('fills them on a saved search’s page too, for what the search sells', async () => {
    const user = await newUser();
    const row = await saved(user);
    const values = fields({ sells: 'product' });
    claude.answer(MESSAGES_PATH, claudeAnswer({ painPoints }));
    expect(await ask(editActions.painPoints, user, { id: row.id, form: pairs(values) })).toEqual({ data: { drafted: 'pain points', values: { ...values, painPoints: painPoints.join('\n') } } });
    expect(claude.received().slice(-1).map(call => claudeRequest(call).system)).toEqual([expect.stringContaining('someone who sells a product')]);
    expect(await storedSearches(user)).toEqual([row]);
  });

  it('refuses a kind that is not one and marks it cannot read, clearing those, and logs which fields', async () => {
    const user = await newUser();
    const before = claude.received().length;
    const logs = captureLogs();
    const values = fields({ sells: 'both', examples: 'not JSON' });
    const outcome = await draftPains(user, values, logs);
    expect(outcome).toMatchObject({ failure: { status: 400, data: { errors: { sells: 'Pick a service or a product.', examples: expect.any(String) }, values: { ...values, examples: '[]' } } } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Draft refused: some fields are not valid', workspaceId: await workspaceIdOf(user), fields: ['sells', 'examples'] }));
    expect(claude.received()).toHaveLength(before);
  });

  it('asks Claude for nothing without an offer, an audience or a key, and says so when Claude declines', async () => {
    const before = claude.received().length;
    const empty = fields({ offer: ' ', audience: '', painPoints: '' });
    expect(await draftPains(await newUser(), empty)).toEqual({ failure: { status: 400, data: { errors: { offer: 'Say what you sell and where.', audience: 'Say whose posts count.' }, values: empty } } });
    const values = fields();
    const refusedPains = (status: number, message: string) => ({ failure: { status, data: { errors: { draftPainPoints: message }, values } } });
    expect(await draftPains(await lifetimeUser(), values)).toEqual(refusedPains(409, 'Save your Claude key in Provider keys first.'));
    expect(claude.received()).toHaveLength(before);
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await draftPains(await newUser(), values)).toEqual(refusedPains(422, 'Claude could not draft pain points for this offer. Reword it or your business profile, or write the pain points yourself.'));
    for (let tries = 0; tries < 3; tries += 1) claude.answer(MESSAGES_PATH, claudeAnswer({ painPoints: ['only one'] }));
    // Nothing is wrong with the offer when the answer is what cannot be used.
    expect(await draftPains(await newUser(), values)).toEqual(refusedPains(503, 'Claude’s draft could not be used. Try again, or write the pain points yourself.'));
    claude.answer(MESSAGES_PATH, { status: 529, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type: 'overloaded_error', message: 'No.' } } });
    expect(await draftPains(await newUser(), values)).toEqual(refusedPains(503, 'Claude is busy or down. Try again in a minute, or write the pain points yourself.'));
  });
});

describe('drafting phrases', () => {
  const drafted = { phrases: Array.from({ length: 10 }, (_, n) => `need a pool ${String.fromCharCode(97 + n)}`), exclusions: ['for hire', 'my services'] };
  const refusedDraft = (status: number, message: string, values: SearchValues, field = 'draft') => ({ failure: { status, data: { errors: { [field]: message }, values } } });

  it('fills both lists from the offer, leaving the other fields as typed, and saves nothing', async () => {
    const user = await newUser();
    // The other fields need not be right yet.
    const values = fields({ name: '', painPoints: 'no builder calls back\n prices keep changing \n\nNo builder calls back', phrases: 'old', sites: [], minScore: '' });
    claude.answer(MESSAGES_PATH, claudeAnswer(drafted));
    expect(await draft(user, values)).toEqual({ data: { drafted: 'phrases', values: { ...values, phrases: drafted.phrases.join('\n'), exclusions: 'for hire\nmy services' } } });
    expect(claudeRequest(single(claude.received().slice(-1))).input).toEqual({ offer: 'Custom pools in Austin', audience: 'Homeowners', painPoints: ['no builder calls back', 'prices keep changing'] });
    expect(await storedSearches(user)).toEqual([]);
  });

  it('drafts for what the search sells, and asks Claude for nothing when that is neither a product nor a service', async () => {
    const user = await newUser();
    claude.answer(MESSAGES_PATH, claudeAnswer(drafted));
    expect(await draft(user, fields({ sells: 'product' }))).toMatchObject({ data: { drafted: 'phrases', values: { sells: 'product' } } });
    expect(claude.received().slice(-1).map(call => claudeRequest(call).system)).toEqual([expect.stringContaining('someone who sells a product')]);
    const before = claude.received().length;
    const neither = fields({ sells: 'both' });
    expect(await draft(user, neither)).toEqual(refusedDraft(400, 'Pick a service or a product.', neither, 'sells'));
    const unsaid = fields({ sells: 'both', offer: ' ', name: '' });
    expect(await draft(user, unsaid)).toEqual({ failure: { status: 400, data: { errors: { sells: 'Pick a service or a product.', offer: 'Say what you sell and where.' }, values: unsaid } } });
    expect(claude.received()).toHaveLength(before);
  });

  it('drafts in the language of the search, which must be one of the list', async () => {
    const user = await newUser();
    claude.answer(MESSAGES_PATH, claudeAnswer(drafted));
    expect(await draft(user, fields({ language: 'pt' }))).toMatchObject({ data: { drafted: 'phrases', values: { language: 'pt' } } });
    expect(claude.received().slice(-1).map(call => claudeRequest(call).system)).toEqual([expect.stringContaining('Write both in Portuguese')]);
    const before = claude.received().length;
    const unknown = fields({ language: 'fr' });
    expect(await draft(user, unknown)).toEqual(refusedDraft(400, 'Pick a language from the list.', unknown, 'language'));
    expect(claude.received()).toHaveLength(before);
  });

  it('drafts by how the search charges and its smallest budgets, which must be right', async () => {
    const user = await newUser();
    claude.answer(MESSAGES_PATH, claudeAnswer(drafted));
    await draft(user, fields({ name: '', charges: 'free_build', minBudgets: '$50 per design' }));
    expect(claudeRequest(single(claude.received().slice(-1))).system).toMatch(/instead of upfront[^]*turns down low budgets/);
    const before = claude.received().length;
    const bad = fields({ minBudgets: 'fifty' });
    expect(await draft(user, bad)).toEqual(refusedDraft(400, 'Write “fifty” as an amount in $, R$ or € and its unit, such as $50 per design.', bad, 'minBudgets'));
    expect(claude.received()).toHaveLength(before);
  });

  it('asks Claude for nothing without an audience or pain points', async () => {
    const before = claude.received().length;
    const values = fields({ audience: '', painPoints: '' });
    expect(await draft(await newUser(), values)).toEqual({ failure: { status: 400, data: { errors: { audience: 'Say whose posts count.', painPoints: 'Write at least one pain point.' }, values } } });
    expect(claude.received()).toHaveLength(before);
  });

  it('asks Claude for nothing without an offer or a key', async () => {
    const before = claude.received().length;
    const empty = fields({ offer: ' ' });
    expect(await draft(await newUser(), empty)).toEqual(refusedDraft(400, 'Say what you sell and where.', empty, 'offer'));
    const values = fields();
    expect(await draft(await lifetimeUser(), values)).toEqual(refusedDraft(409, 'Save your Claude key in Provider keys first.', values));
    expect(claude.received()).toHaveLength(before);
  });

  it('says what to do when Claude declines, is down or turns the workspace’s key down', async () => {
    const values = fields();
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await draft(await newUser(), values)).toEqual(refusedDraft(422, 'Claude could not draft phrases for this offer. Reword it or your business profile, or write the phrases yourself.', values));
    const failing = (status: number, type: string) => claude.answer(MESSAGES_PATH, { status, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type, message: 'No.' } } });
    failing(529, 'overloaded_error');
    expect(await draft(await newUser(), values)).toEqual(refusedDraft(503, 'Claude is busy or down. Try again in a minute, or write the phrases yourself.', values));
    failing(401, 'authentication_error');
    expect(await draft(await lifetimeUser('anthropic'), values)).toEqual(refusedDraft(409, 'Your Claude key does not work. Save it again in Provider keys.', values));
    const resealed = await lifetimeUser();
    await saveProviderKey(db(), captureLogs().logger, randomBytes(32), await workspaceIdOf(resealed), 'anthropic', { apiKey: 'sealed-before' }, new Date());
    const before = claude.received().length;
    expect(await draft(resealed, values)).toEqual(refusedDraft(409, 'Your Claude key does not work. Save it again in Provider keys.', values));
    expect(claude.received()).toHaveLength(before);
    // The user can do nothing about the app's own key, so that is an error of the app.
    failing(401, 'authentication_error');
    await expect(draft(await newUser(), values)).rejects.toThrow();
  });
});

describe('previewing a search', () => {
  const PERPLEXITY = '/perplexity/search';
  const refusedPreview = (status: number, message: string, values: SearchValues) => ({ failure: { status, data: { errors: { preview: message }, values } } });
  const preview = (user: User, values: SearchValues) => ask(newActions.preview, user, { form: pairs(values) });
  const canPreview = async (user: User) => builderIn(await ask(loadNew, user)).canPreview;
  const claudeFails = (status: number, type: string) => claude.answer(MESSAGES_PATH, { status, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type, message: 'No.' } } });
  /** Fields with one phrase, so a preview makes one search. */
  const onePhrase = (overrides: Partial<SearchValues> = {}) => fields({ phrases: `need a pool ${randomWord()}`, ...overrides });
  const finds = (count: number) => ({ body: { results: Array.from({ length: count }, (_, n) => ({ title: `Pool wanted ${n}`, url: `https://www.reddit.com/r/pools/comments/${n}/`, snippet: 'Who can build one?', date: '2449-12-31' })) } });
  beforeEach(() => {
    providers.respond(PERPLEXITY, () => finds(1));
    answerScores(claude);
  });

  it('shows what the search finds, scored, once on the app’s keys, and saves nothing', async () => {
    const user = await newUser();
    const values = onePhrase({ examples: JSON.stringify([{ title: 'Old', summary: 'Sells pumps.', relevant: false }]) });
    await saveBusiness(app.connection.db, captureLogs().logger, await workspaceIdOf(user), { industry: 'Pools', services: 'Gunite pools', rates: null, area: 'Austin', portfolio: [] }, new Date());
    const { type, intent, summary, location, budget } = PLAIN_SCORE;
    expect(await preview(user, values)).toEqual({
      data: { preview: { finds: [{ type, intent, summary, location, budget, url: 'https://www.reddit.com/r/pools/comments/0/', site: 'Reddit', title: 'Pool wanted 0', publishedAt: new Date('2449-12-31T00:00:00.000Z'), budgetAmount: null, budgetUnit: null, budgetCurrency: null, low: false, good: false }], found: 1, days: 3, groups: [{ found: 1, scored: 1, scores: [intent] }] }, values }
    });
    expect(claudeRequest(single(claude.received().slice(-1))).context).toEqual({ offer: values.offer, audience: 'Homeowners', painPoints: ['no builder calls back'], business: { industry: 'Pools', services: 'Gunite pools', rates: null, area: 'Austin' }, phrases: [values.phrases], examples: JSON.parse(values.examples) });
    expect(await storedSearches(user)).toEqual([]);
    expect(await canPreview(user)).toBe(false);
    const before = providers.received().length;
    expect(await preview(user, values)).toEqual(refusedPreview(409, 'Your workspace has had its free preview. Save the search to run it.', values));
    expect(providers.received()).toHaveLength(before);
  });

  it('refuses a search of the free platforms alone, which it leaves out, and keeps the free preview', async () => {
    const user = await newUser();
    const values = fields({ sites: [], providers: [] });
    const before = [claude.received().length, providers.received().length];
    expect(await ask(newActions.preview, user, { form: pairs(values) })).toEqual({ failure: { status: 400, data: { errors: { preview: 'A preview shows what your search engines find. Pick a platform and a search engine to see one.' }, values } } });
    expect([claude.received().length, providers.received().length]).toEqual(before);
    expect(builderIn(await ask(loadNew, user)).canPreview).toBe(true);
  });

  it('refuses bad fields as saving does, and a missing key, without a search', async () => {
    const user = await newUser();
    const before = providers.received().length;
    const bad = onePhrase({ name: '' });
    expect(await preview(user, bad)).toEqual({ failure: { status: 400, data: { errors: { name: 'Name this search.' }, values: bad } } });
    const values = onePhrase({ providers: ['tavily'] });
    expect(await preview(user, values)).toEqual(refusedPreview(409, 'Tavily is not available yet.', values));
    expect(await preview(await lifetimeUser(), values)).toEqual(refusedPreview(409, 'Save your Tavily and Anthropic (Claude) keys in Provider keys first.', values));
    expect(providers.received()).toHaveLength(before);
    expect(await canPreview(user)).toBe(true);
  });

  it('says what to do when an engine or Claude fails, and leaves the free preview', async () => {
    const values = onePhrase();
    const [user, own] = [await newUser(), await lifetimeUser('perplexity', 'anthropic')];
    providers.answer(PERPLEXITY, { status: 500, body: 'secret words' });
    expect(await preview(user, values)).toEqual(refusedPreview(503, 'Perplexity could not run the search. Try again in a minute. A preview that fails does not use up your free one.', values));
    providers.answer(PERPLEXITY, { status: 401, body: 'secret words' });
    expect(await preview(own, values)).toEqual(refusedPreview(503, 'Perplexity could not run the search. Check your Perplexity key in Provider keys, or try again in a minute.', values));
    // Nothing is wrong with the key when the engine is down.
    providers.answer(PERPLEXITY, { status: 500 });
    expect(await preview(own, values)).toEqual(refusedPreview(503, 'Perplexity could not run the search. Try again in a minute.', values));
    claudeFails(529, 'overloaded_error');
    expect(await preview(user, values)).toEqual(refusedPreview(503, 'Claude is busy or down. Try the preview again in a minute.', values));
    claudeFails(401, 'authentication_error');
    expect(await preview(own, values)).toEqual(refusedPreview(409, 'Your Claude key does not work. Save it again in Provider keys.', values));
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await preview(user, values)).toEqual(refusedPreview(422, 'Claude could not score what this search found. Reword the offer, or try other phrases.', values));
    claudeFails(401, 'authentication_error');
    await expect(preview(user, values)).rejects.toThrow();
    expect(await canPreview(user)).toBe(true);
    expect(await preview(user, values)).toMatchObject({ data: { preview: { found: 1 } } });
  });

  it('previews as often as asked on the workspace’s own keys, for a saved search too', async () => {
    const own = await lifetimeUser('perplexity', 'anthropic');
    const row = await saved(own);
    for (const [handler, id] of [[newActions.preview, undefined], [editActions.preview, row.id]] as const) expect(await ask(handler, own, { id, form: pairs(onePhrase()) })).toMatchObject({ data: { preview: { found: 1 } } });
    expect(await canPreview(own)).toBe(true);
    expect(await storedSearches(own)).toEqual([row]);
  });

  it('has the next draft learn from the marked finds, and names a field that keeps it from doing so', async () => {
    const user = await newUser();
    const marks = [{ title: 'Pool wanted', summary: 'Wants a pool.', relevant: true }];
    const drafted = { phrases: Array.from({ length: 10 }, (_, n) => `need a pool ${String.fromCharCode(97 + n)}`), exclusions: ['for hire'] };
    const values = onePhrase({ examples: JSON.stringify(marks) });
    const contextOf = async (sent: SearchValues) => {
      claude.answer(MESSAGES_PATH, claudeAnswer(drafted));
      expect(await draft(user, sent)).toMatchObject({ data: { drafted: 'phrases', values: { examples: sent.examples } } });
      return claudeRequest(claude.received().at(-1)!).context;
    };
    expect(await contextOf(values)).toEqual({ business: null, tried: { phrases: [values.phrases], examples: marks } });
    for (const name of ['', values.name]) expect(await contextOf({ ...values, name, examples: '[]' })).toEqual({ business: null, tried: null });
    const before = claude.received().length;
    const unnamed = { ...values, name: '' };
    expect(await draft(user, unnamed)).toEqual({ failure: { status: 400, data: { errors: { name: 'Name this search.' }, values: unnamed } } });
    expect(claude.received()).toHaveLength(before);
  });
});

describe('editing a search', () => {
  it('opens one saved before searches had an audience and pain points with both empty, and asks for them', async () => {
    const user = await newUser();
    const values = fields();
    const row = await saved(user, values);
    await db().update(searches).set({ audience: null, painPoints: null }).where(eq(searches.id, row.id));
    const opened = { ...values, audience: '', painPoints: '' };
    expect(builderIn(await ask(loadEdit, user, { id: row.id })).values).toEqual(opened);
    expect(await ask(editActions.save, user, { id: row.id, form: pairs(opened) })).toEqual({ failure: { status: 400, data: { errors: { audience: 'Say whose posts count.', painPoints: 'Write at least one pain point.' }, values: opened } } });
  });

  it('shows the saved search as its fields, and saves changes in its place', async () => {
    const user = await newUser();
    const values = fields({ sites: ['reddit', 'x'], providers: ['perplexity', 'xai'], examples: JSON.stringify([{ title: 'Pool wanted', summary: 'Wants a pool.', relevant: true }]) });
    const row = await saved(user, values);
    expect(builderIn(await ask(loadEdit, user, { id: row.id })).values).toEqual(values);
    const changed = fields({ name: 'Spas', sells: 'product', offer: 'Hot tubs', audience: 'Hotels', painPoints: 'cold guests\nhigh bills', charges: 'monthly', language: 'pt', minBudgets: 'R$1,500.50 per mês\n€9 per month', minScore: '55', exclusions: '' });
    expect(await ask(editActions.save, user, { id: row.id, form: pairs(changed) })).toEqual(TO_LIST);
    expect(await storedSearches(user)).toEqual([expect.objectContaining({ id: row.id, name: 'Spas', sells: 'product', offer: 'Hot tubs', audience: 'Hotels', painPoints: ['cold guests', 'high bills'], charges: 'monthly', language: 'pt', minBudgets: [{ amount: 1500.5, currency: 'BRL', unit: 'mês' }, { amount: 9, currency: 'EUR', unit: 'month' }], minScore: 55, exclusions: [] })]);
    expect(builderIn(await ask(loadEdit, user, { id: row.id })).values).toEqual(changed);
    await ask(editActions.save, user, { id: row.id, form: pairs({ ...changed, minBudgets: '' }) });
    expect(await storedSearches(user)).toEqual([expect.objectContaining({ id: row.id, minBudgets: [] })]);
  });

  it('asks its engines in its new language from then on, and leaves another search of the same phrase in its own', async () => {
    const user = await newUser();
    const values = fields();
    const [row, other] = [await saved(user, values), await saved(user, values)];
    const languagesOf = async (searchId: string) => new Set((await db().select({ language: queries.language }).from(searchQueries).innerJoin(queries, eq(queries.id, searchQueries.queryId)).where(eq(searchQueries.searchId, searchId))).map(({ language }) => language));
    expect([await languagesOf(row.id), await languagesOf(other.id)]).toEqual([new Set(['en']), new Set(['en'])]);
    await ask(editActions.save, user, { id: row.id, form: pairs({ ...values, language: 'es' }) });
    expect([await languagesOf(row.id), await languagesOf(other.id)]).toEqual([new Set(['es']), new Set(['en'])]);
  });

  it('answers 404 to a search that is another workspace’s, unknown or not an id, and changes nothing', async () => {
    const [owner, stranger] = [await newUser(), await newUser()];
    const row = await saved(owner);
    for (const id of [row.id, randomUUID(), 'not-an-id']) {
      expect(await ask(loadEdit, stranger, { id })).toEqual(NOT_FOUND);
      expect(await ask(editActions.save, stranger, { id, form: pairs(fields()) })).toEqual(NOT_FOUND);
    }
    expect(await storedSearches(owner)).toEqual([row]);
    expect(await storedSearches(stranger)).toEqual([]);
  });

  it('keeps the search as it was when a change is refused', async () => {
    const user = await newUser();
    const row = await saved(user);
    const logs = captureLogs();
    expect(await ask(editActions.save, user, { id: row.id, form: pairs(fields({ phrases: '' })), logs })).toMatchObject({ failure: { status: 400 } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Search refused: some fields are not valid', action: 'save', searchId: row.id }));
    expect(await ask(editActions.save, user, { id: row.id, form: pairs(fields({ providers: ['exa'] })) })).toMatchObject({ failure: { status: 409 } });
    expect(await storedSearches(user)).toEqual([row]);
  });
});

describe('notifying of new finds', () => {
  it('starts when it is turned on, goes on from then through other edits, and stops when it is turned off', async () => {
    const user = await newUser();
    const row = await saved(user, fields({ notify: true }));
    const since = row.notifySince!;
    expect(since).toEqual(new Date());
    const change = async (values: SearchValues) => {
      expect(await ask(editActions.save, user, { id: row.id, form: pairs(values) })).toEqual(TO_LIST);
      const [search] = (await ask(loadList, user) as { data: { searches: { notifies: boolean }[] } }).data.searches;
      return { since: (await storedSearches(user))[0]!.notifySince, shown: search!.notifies, ticked: builderIn(await ask(loadEdit, user, { id: row.id })).values.notify };
    };
    const later = new Date(since.getTime() + 60_000);
    vi.setSystemTime(later);
    try {
      expect(await change(fields({ name: 'Spas', notify: true }))).toEqual({ since, shown: true, ticked: true });
      expect(await change(fields())).toEqual({ since: null, shown: false, ticked: false });
      expect(await change(fields({ notify: true }))).toEqual({ since: later, shown: true, ticked: true });
    } finally {
      vi.setSystemTime(since);
    }
  });
});

describe('the list of searches', () => {
  it('shows the workspace’s own searches in the order they were saved, with the credits each takes', async () => {
    const [user, other] = [await newUser(), await newUser()];
    await saved(other);
    const first = await saved(user);
    const second = await saved(user, fields({ name: 'Spas', phrases: `hot tub ${randomWord()}`, frequency: '1d' }));
    await ask(listActions.pause, user, { form: { search: second.id } });
    const noEmails = { slowed: null, client: null, notifies: false, emails: null, emailsPaused: false, emailFailedAt: null };
    expect(await listOf(user)).toEqual([
      { id: first.id, name: 'Pools', offer: 'Custom pools in Austin', phrases: 2, rotates: false, freeOnly: false, subreddits: [], frequency: 'Every hour', paused: false, keyless: [], estimate: { credits: 2_880, perPost: 0 }, ...noEmails },
      { id: second.id, name: 'Spas', offer: 'Custom pools in Austin', phrases: 1, rotates: false, freeOnly: false, subreddits: [], frequency: 'Every day', paused: true, keyless: [], estimate: { credits: 60, perPost: 0 }, ...noEmails }
    ]);
    const free = await newUser();
    await saved(free, fields({ sites: [], providers: [] }));
    expect(await listOf(free)).toMatchObject([{ freeOnly: true, estimate: null }]);
    const own = await lifetimeUser('perplexity', 'anthropic');
    await saved(own);
    expect(await listOf(own)).toMatchObject([{ estimate: null }]);
  });

  it('names the subreddits where a search found good posts, on its page too, but not one it looks in already', async () => {
    const user = await newUser();
    const workspaceId = await workspaceIdOf(user);
    const [row, quiet] = [await saved(user), await saved(user)];
    for (const [name, count] of [['localseo', 2], ['pools', 1]] as const)
      for (let n = 0; n < count; n += 1) {
        const { id: findId } = await newWorkspaceFind(db(), workspaceId);
        await db().update(workspaceFinds).set({ searchId: row.id, communityId: await joinAt(db(), workspaceId, `https://www.reddit.com/r/${name}/comments/0`, 'reddit') }).where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, findId)));
      }
    const suggestions = async () => [(await listOf(user) as unknown as { subreddits: unknown }[]).map(search => search.subreddits), builderIn(await ask(loadEdit, user, { id: row.id })).suggestedSubreddits, builderIn(await ask(loadEdit, user, { id: quiet.id })).suggestedSubreddits];
    const [localseo, pools] = [{ name: 'localseo', finds: 2 }, { name: 'pools', finds: 1 }];
    expect(await suggestions()).toEqual([[[localseo, pools], []], [localseo, pools], []]);
    await db().update(searches).set({ subreddits: ['localseo'] }).where(eq(searches.id, row.id));
    expect(await suggestions()).toEqual([[[pools], []], [pools], []]);
    expect(builderIn(await ask(loadNew, user)).suggestedSubreddits).toEqual([]);
  });

  it('says how long a search that found nothing waits between runs, until it is resumed', async () => {
    const user = await newUser();
    const search = await saved(user, fields({ frequency: '15m' }));
    const slowed = async () => (await listOf(user)).map(each => each.slowed);
    const waits = async (emptyRuns: number) => {
      await db().update(searches).set({ emptyRuns, slowedUntil: new Date() }).where(eq(searches.id, search.id));
      return slowed();
    };
    expect([await waits(1), await waits(2), await waits(4), await waits(8)]).toEqual([['30 minutes'], ['1 hour'], ['4 hours'], ['64 hours']]);
    await db().update(searches).set({ frequency: '12h' }).where(eq(searches.id, search.id));
    expect([await waits(1), await waits(2)]).toEqual([['1 day'], ['2 days']]);
    await ask(listActions.pause, user, { form: { search: search.id } });
    await ask(listActions.resume, user, { form: { search: search.id } });
    expect(await slowed()).toEqual([null]);
  });

  it('pauses, resumes and deletes a search', async () => {
    const user = await newUser();
    const row = await saved(user);
    const done = { data: { changed: true } };
    const form = { search: row.id };
    expect(await ask(listActions.pause, user, { form })).toEqual(done);
    expect((await storedSearches(user))[0]!.pausedAt).toEqual(new Date());
    expect(await ask(listActions.resume, user, { form })).toEqual(done);
    expect((await storedSearches(user))[0]!.pausedAt).toBeNull();
    expect(await ask(listActions.delete, user, { form })).toEqual(done);
    expect(await storedSearches(user)).toEqual([]);
  });

  it('changes no search of another workspace, and says when one is not there', async () => {
    const [owner, stranger] = [await newUser(), await newUser()];
    const row = await saved(owner);
    const gone = 'That search is not there any more.';
    const noEmails = 'That search does not email its finds any more.';
    for (const [action, form] of [[listActions.pause, gone], [listActions.resume, gone], [listActions.delete, gone], [listActions.pauseEmails, noEmails], [listActions.resumeEmails, noEmails]] as const) {
      expect(await ask(action, stranger, { form: { search: row.id } })).toMatchObject({ failure: { status: 404, data: { errors: { form } } } });
      expect(await ask(action, stranger, { form: { search: 'x' } })).toMatchObject({ failure: { status: 400, data: { errors: { search: 'Pick a search from the list.' } } } });
      expect(await ask(action, stranger, { form: {} })).toMatchObject({ failure: { status: 400 } });
    }
    expect(await storedSearches(owner)).toEqual([row]);
  });
});

describe('emails of new finds', () => {
  const DAILY = { emailFrequency: '1d', emailHour: '9', emailTimeZone: 'America/Sao_Paulo' };
  const start = new Date('2450-01-01T00:00:00.000Z');
  afterEach(() => vi.setSystemTime(start));

  it('are saved with a search and shown again, and stay on from when they were turned on through an edit', async () => {
    const user = await newUser();
    const row = await saved(user, fields(DAILY));
    const on = { emailFrequency: '1d', emailHour: 9, emailWeekday: null, emailTimeZone: 'America/Sao_Paulo', emailSince: start, emailPausedAt: null };
    expect(row).toMatchObject({ ...on, emailNextAt: new Date('2450-01-01T12:00:00.000Z') });
    expect(builderIn(await ask(loadEdit, user, { id: row.id })).values).toMatchObject({ ...DAILY, emailWeekday: '1' });
    expect(await listOf(user)).toMatchObject([{ emails: 'every day at 9:00 AM (America/Sao Paulo)', emailsPaused: false }]);
    const later = new Date('2450-01-05T00:00:00.000Z');
    vi.setSystemTime(later);
    const change = (values: Partial<SearchValues>) => ask(editActions.save, user, { id: row.id, form: pairs(fields(values)) });
    // An email that is due when its search is edited still comes; the new schedule counts after it.
    await change({ emailFrequency: 'immediate' });
    const edited = (await storedSearches(user))[0]!;
    expect(edited).toMatchObject({ ...on, emailFrequency: 'immediate', emailHour: null, emailTimeZone: null, emailNextAt: new Date('2450-01-01T12:00:00.000Z') });
    // Turned off and on again, they start over.
    await change({});
    expect((await storedSearches(user))[0]).toMatchObject({ emailFrequency: null, emailNextAt: null, emailSince: null });
    expect(await listOf(user)).toMatchObject([{ emails: null }]);
    await change({ emailFrequency: '7d', emailHour: '9', emailWeekday: '0', emailTimeZone: 'UTC' });
    expect((await storedSearches(user))[0]).toMatchObject({ emailFrequency: '7d', emailWeekday: 0, emailSince: later, emailNextAt: new Date('2450-01-09T09:00:00.000Z') });
    await change({ emailFrequency: '1d', emailHour: '9', emailTimeZone: 'UTC' });
    expect((await storedSearches(user))[0]!.emailNextAt).toEqual(new Date('2450-01-05T09:00:00.000Z'));
    await change({ emailFrequency: '7d', emailHour: '9', emailWeekday: '0', emailTimeZone: 'UTC' });
    expect(builderIn(await ask(loadEdit, user, { id: row.id })).values).toMatchObject({ emailFrequency: '7d', emailHour: '9', emailWeekday: '0', emailTimeZone: 'UTC' });
  });

  it('pause and resume on the list, stay paused through an edit, and the list says when the last one failed', async () => {
    const user = await newUser();
    const row = await saved(user, fields(DAILY));
    const done = { data: { changed: true } };
    const form = { search: row.id };
    expect(await ask(listActions.pauseEmails, user, { form })).toEqual(done);
    await ask(editActions.save, user, { id: row.id, form: pairs(fields(DAILY)) });
    expect((await storedSearches(user))[0]!.emailPausedAt).toEqual(start);
    expect(await listOf(user)).toMatchObject([{ paused: false, emailsPaused: true, emailFailedAt: null }]);
    const later = new Date('2450-01-05T00:00:00.000Z');
    vi.setSystemTime(later);
    expect(await ask(listActions.resumeEmails, user, { form })).toEqual(done);
    expect((await storedSearches(user))[0]).toMatchObject({ emailPausedAt: null, emailSince: later });
    await db().insert(notifications).values({ workspaceId: await workspaceIdOf(user), searchId: row.id, channel: 'email', attemptedAt: start, failedAt: later });
    expect(await listOf(user)).toMatchObject([{ emailsPaused: false, emailFailedAt: later }]);
  });
});

describe('who may see and change searches', () => {
  const every = (id: string): [unknown, Asked][] => [
    [loadList, {}],
    [loadNew, {}],
    [loadEdit, { id }],
    [listActions.pause, { form: { search: id } }],
    [listActions.resume, { form: { search: id } }],
    [listActions.pauseEmails, { form: { search: id } }],
    [listActions.resumeEmails, { form: { search: id } }],
    [listActions.delete, { form: { search: id } }],
    [newActions.draft, { form: pairs(fields()) }],
    [newActions.painPoints, { form: pairs(fields()) }],
    [newActions.preview, { form: pairs(fields()) }],
    [newActions.save, { form: pairs(fields()) }],
    [editActions.draft, { id, form: pairs(fields()) }],
    [editActions.painPoints, { id, form: pairs(fields()) }],
    [editActions.preview, { id, form: pairs(fields()) }],
    [editActions.save, { id, form: pairs(fields()) }]
  ];

  it('refuses a signed-out visitor', async () => {
    for (const [handler, asked] of every(randomUUID())) await expect(ask(handler, undefined, asked)).rejects.toThrow(SIGNED_OUT);
  });

  it('refuses a member of another’s workspace, logged, and changes nothing', async () => {
    const owner = await newUser();
    const row = await saved(owner);
    const member = await memberOf(owner);
    const before = claude.received().length;
    for (const [handler, asked] of every(row.id)) {
      const logs = captureLogs();
      expect(await ask(handler, member, { ...asked, logs })).toEqual({ error: { status: 403, message: 'Only the workspace’s owner can see and change its searches.' } });
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Refused: the user owns no workspace', what: 'searches', userId: member.id }));
    }
    expect(claude.received()).toHaveLength(before);
    expect(await storedSearches(owner)).toEqual([row]);
  });
});

describe('a search for a client', () => {
  const newClient = async (user: User) => single(await db().insert(clients).values({ workspaceId: await workspaceIdOf(user), name: 'Acme', tasksPerDay: 1, hour: 9, timeZone: 'UTC', notify: true, email: false, nextAt: new Date('2460-01-01T00:00:00.000Z') }).returning());
  const loadFor = async (user: User, client: string) => {
    const event = await webEvent(app.connection, `/app/searches/new?${new URLSearchParams({ client }).toString()}`, { token: await tokenFor(app.connection, user) });
    return outcomeOf(() => (loadNew as Handler)(event as never));
  };

  it('starts from a link to one, and sends no alerts of its own, whatever the hidden fields say', async () => {
    const user = await newUser();
    const client = await newClient(user);
    const builder = builderIn(await loadFor(user, client.id));
    expect(builder).toMatchObject({ values: { client: client.id }, clients: [{ id: client.id, name: 'Acme' }] });
    const alerts = { notify: true, emailFrequency: '1d', emailHour: 'x', emailTimeZone: 'Nowhere' };
    const row = await saved(user, fields({ ...alerts, client: client.id }));
    expect(row).toMatchObject({ clientId: client.id, notifySince: null, emailFrequency: null });
    expect(builderIn(await ask(loadEdit, user, { id: row.id })).values.client).toBe(client.id);
    expect(await listOf(user)).toMatchObject([{ client: 'Acme', notifies: false, emails: null }]);
    // Without a client, its own alerts count again.
    await ask(editActions.save, user, { id: row.id, form: pairs(fields({ notify: true })) });
    expect((await storedSearches(user))[0]).toMatchObject({ clientId: null, notifySince: new Date() });
  });

  it('stops sending its own alerts once it is edited to be for one', async () => {
    const user = await newUser();
    const client = await newClient(user);
    const row = await saved(user, fields({ notify: true, emailFrequency: '1h' }));
    expect(row).toMatchObject({ clientId: null, notifySince: expect.any(Date), emailFrequency: '1h' });
    expect(await ask(editActions.save, user, { id: row.id, form: pairs(fields({ notify: true, emailFrequency: '1h', client: client.id })) })).toMatchObject({ redirect: { status: 303 } });
    expect((await storedSearches(user))[0]).toMatchObject({ clientId: client.id, notifySince: null, emailFrequency: null, emailNextAt: null });
  });

  it('is refused for a client of another workspace or one that is gone', async () => {
    const user = await newUser();
    const theirs = await newClient(await newUser());
    const row = await saved(user);
    for (const client of [theirs.id, randomUUID()]) {
      expect(await loadFor(user, client)).toEqual(NOT_FOUND);
      const refused = { failure: { status: 409, data: { errors: { client: 'That client is not there any more. Pick another, or none.' } } } };
      expect(await ask(newActions.save, user, { form: pairs(fields({ client })) })).toMatchObject(refused);
      expect(await ask(editActions.save, user, { id: row.id, form: pairs(fields({ client })) })).toMatchObject(refused);
    }
    expect(await ask(newActions.save, user, { form: pairs(fields({ client: 'x' })) })).toMatchObject({ failure: { status: 400, data: { errors: { client: 'Pick from the list.' } } } });
    expect(await storedSearches(user)).toEqual([row]);
  });
});
