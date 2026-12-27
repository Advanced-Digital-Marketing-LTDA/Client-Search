import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ClaudeKeyRefused } from '#lib/server/ai/claude.js';
import { createUser, findUserByEmail, type User } from '#lib/server/auth/users.js';
import { saveBusiness } from '#lib/server/business.js';
import { actions, clientDays, clients, clientTasks, communities, creditEntries, findRatings, finds, findScores, memberships, replyIdeas, searches, workspaceFinds, workspaces } from '#lib/server/db/schema.js';
import type { Currency } from '#lib/search/budgets.js';
import type { Minimum } from '#lib/search/budgets.js';
import { PLATFORM_IDS, type PlatformId } from '#lib/search/sites.js';
import { actionForm, LINK_LIMIT, markDone, undoDone } from '#lib/server/actions.js';
import type { Queryable } from '#lib/server/db/client.js';
import { single } from '#lib/server/db/rows.js';
import { FINDS_PAGE, findForm, MOST_WON, NOTES_LIMIT, type FindStatus } from '#lib/server/finds.js';
import { saveProviderKey } from '#lib/server/providers/keys.js';
import { creditBalance, lockCredits } from '#lib/server/billing/credits.js';
import { joinCommunities, setStealth } from '#lib/server/communities.js';
import { deleteClient } from '#lib/server/clients.js';
import { deleteSearch } from '#lib/server/runner/searches.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from '#lib/server/testing/claude-stand-in.js';
import { addPost, joinAt } from '#lib/server/testing/communities.js';
import { newFind } from '#lib/server/testing/finds.js';
import { whileHeld } from '#lib/server/testing/locks.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '#lib/server/testing/search-stand-in.js';
import { ADMIN_EMAIL, outcomeOf, startWebApp, TEST_PROVIDER_KEY_ENCRYPTION_KEY, tokenFor, webEvent, type Outcome, type WebApp } from '#lib/server/testing/web.js';
import type { FindType } from '#lib/server/ai/find-types.js';
import { actions as listActions, load as loadList } from './+page.server.js';
import { actions as findActions, load as loadFind } from './finds/[id]/+page.server.js';

let app: WebApp;
let claude: SearchStandIn;
beforeAll(async () => {
  claude = await startSearchStandIn();
  app = await startWebApp({ ANTHROPIC_API_KEY: 'claude-app' }, { claude: claude.origin });
});
afterAll(async () => {
  await app.close();
  await claude.close();
});

const NOT_FOUND = { error: { status: 404, message: 'Not Found' } };
const GONE = { failure: { status: 404, data: { errors: { form: 'That find is not there any more.' }, values: {} } } };
const NOT_OWNER = { error: { status: 403, message: 'Only the workspace’s owner can see and change its finds.' } };
const SIGNED_OUT = 'A guarded route ran without a session; the auth hook did not run';

const db = () => app.connection.db;
const quiet = () => captureLogs().logger;
const newUser = () => createUser(db(), quiet(), { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
const workspaceIdOf = async (user: User) => (await db().select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)))[0]!.id;
/** A user who belongs only to another's workspace. */
async function memberOf(owner: User) {
  const member = await newUser();
  await db().update(memberships).set({ workspaceId: await workspaceIdOf(owner), role: 'member' }).where(eq(memberships.userId, member.id));
  return member;
}

const addSearch = async (user: User, name = 'Pools', minScore = 70, minBudgets: Minimum[] | null = null) =>
  single(await db().insert(searches).values({ workspaceId: await workspaceIdOf(user), name, minScore, minBudgets, phrases: ['pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1h', pausedAt: new Date() }).returning({ id: searches.id })).id;

interface Given {
  title?: string | null;
  platform?: PlatformId;
  kind?: FindType;
  score?: number;
  /** What it pays for one of a unit of its search, in dollars unless another currency is given. */
  pays?: [amount: number, unit: string, currency?: Currency];
  status?: FindStatus;
  savedAt?: Date | null;
  searchId?: string | null;
  publishedAt?: Date | null;
  firstSeenAt?: Date;
  /** When the workspace got it. */
  foundAt?: Date;
}
/** Adds a scored find to the user's workspace and returns its id. */
async function addFind(user: User, { title = 'Need a pool builder', platform, kind = 'request', score = 90, pays, status = 'new', savedAt = null, searchId = null, publishedAt = null, firstSeenAt, foundAt }: Given = {}) {
  const workspaceId = await workspaceIdOf(user);
  const { id } = await newFind(db(), { firstSeenAt });
  await db().update(finds).set({ title, publishedAt, site: platform }).where(eq(finds.id, id));
  await db().insert(workspaceFinds).values({ workspaceId, findId: id, status, statusBeforeHidden: status === 'hidden' ? 'opened' : null, savedAt, searchId, createdAt: foundAt });
  await db().insert(findScores).values({ workspaceId, findId: id, type: kind, intent: score, summary: 'Wants a pool.', location: 'Austin', budget: '$50,000', budgetAmount: pays?.[0], budgetUnit: pays?.[1], budgetCurrency: pays && (pays[2] ?? 'USD'), scoredAt: new Date() });
  return id;
}
/** Gives a find of one user to another too, with a score and place of its own. */
async function share(findId: string, other: User) {
  const workspaceId = await workspaceIdOf(other);
  await db().insert(workspaceFinds).values({ workspaceId, findId });
  await db().insert(findScores).values({ workspaceId, findId, type: 'gig', intent: 99, summary: 'Theirs.', location: 'Denver', budget: '$1', scoredAt: new Date() });
}
const stored = async (user: User, findId: string) => (await db().select().from(workspaceFinds).where(and(eq(workspaceFinds.workspaceId, await workspaceIdOf(user)), eq(workspaceFinds.findId, findId))))[0];

type Run = (event: never) => unknown;
interface Asked {
  id?: string;
  form?: Record<string, string>;
  logs?: ReturnType<typeof captureLogs>;
}
/** Runs a load or an action as the user, or signed out. */
async function ask(handler: unknown, user: User | undefined, { id, form, logs = captureLogs() }: Asked = {}, address = '/app'): Promise<Outcome> {
  const event = await webEvent(app.connection, address, { method: form ? 'POST' : 'GET', token: user && (await tokenFor(app.connection, user)), form });
  Object.assign(event.locals, { log: logs.logger });
  if (id !== undefined) Object.assign(event, { params: { id } });
  return outcomeOf(() => (handler as Run)(event as never));
}

interface Listed {
  email: string;
  inbox: { workspace: string; toDo: string | null; searches: { id: string; name: string }[]; finds: { id: string; status: string; saved: boolean }[]; more: boolean; lower: number; lowBudget: number; neither: number } | null;
}
const listOf = async (user: User, query = '') => ((await ask(loadList, user, {}, `/app?${query}`)) as { data: Listed }).data;
const idsOf = async (user: User, query = '') => (await listOf(user, query)).inbox!.finds.map(find => find.id);
const press = (user: User | undefined, button: keyof typeof listActions, find: string, logs = captureLogs()) => ask(listActions[button], user, { form: { find }, logs });

describe('the list of finds', () => {
  it('links only an admin to the server settings', async () => {
    const admin = (await findUserByEmail(db(), ADMIN_EMAIL)) ?? (await createUser(db(), quiet(), { email: ADMIN_EMAIL, passwordHash: null, verified: true }, new Date()));
    expect(await listOf(admin)).toMatchObject({ admin: true });
    expect(await listOf(await newUser())).toMatchObject({ admin: false });
  });

  it('links its owner to the plan and credits', async () => {
    expect(await listOf(await newUser())).toMatchObject({ hosted: true });
  });

  it('says what its owner has yet to do: the business profile, then a search', async () => {
    const [user, other] = [await newUser(), await newUser()];
    await addSearch(other);
    const toDo = async () => (await listOf(user)).inbox!.toDo;
    expect(await toDo()).toBe('business');
    await saveBusiness(db(), quiet(), await workspaceIdOf(user), { industry: 'Pools', services: 'Pools', rates: null, area: null, portfolio: [] }, new Date());
    expect(await toDo()).toBe('search');
    const id = await addSearch(user);
    expect(await toDo()).toBeNull();
    expect((await listOf(user)).inbox!.searches).toEqual([{ id, name: 'Pools' }]);
  });

  it('shows each find with what Claude said of it and where it stands, the newest posts first', async () => {
    const [user, other] = [await newUser(), await newUser()];
    const searchId = await addSearch(user);
    const at = (days: number) => new Date(Date.UTC(2026, 11, days));
    const posted = await addFind(user, { searchId, publishedAt: at(3), foundAt: at(20), title: null });
    // Another workspace found it long before this one did, which this one is never told.
    const found = await addFind(user, { firstSeenAt: at(1), foundAt: at(5) });
    const newest = await addFind(user, { publishedAt: at(9), foundAt: at(10), status: 'won', savedAt: at(11), kind: 'job' });
    await share(posted, other);
    const { email, inbox } = await listOf(user);
    expect(email).toBe(user.email);
    expect(inbox!.finds.map(find => find.id)).toEqual([newest, found, posted]);
    expect(inbox).toMatchObject({ workspace: 'My workspace', more: false, lower: 0, lowBudget: 0 });
    const link = single(await db().select({ url: finds.url }).from(finds).where(eq(finds.id, posted)));
    expect(inbox?.finds[2]).toEqual({ id: posted, url: link.url, site: 'example.com', title: null, publishedAt: at(3), foundAt: at(20), kind: 'request', score: 90, summary: 'Wants a pool.', location: 'Austin', budget: '$50,000', goodBudget: false, status: 'new', done: false, saved: false, search: 'Pools', place: null });
    expect(inbox!.finds[0]).toMatchObject({ kind: 'job', status: 'won', saved: true, search: null });
    expect((await listOf(other)).inbox!.finds).toEqual([expect.objectContaining({ id: posted, kind: 'gig', score: 99, summary: 'Theirs.', location: 'Denver', budget: '$1' })]);
  });

  it('leaves out finds under the lowest score of their search, or of a new search once theirs is deleted, but for the ones the user saved or acted on', async () => {
    const user = await newUser();
    const [strict, loose] = [await addSearch(user, 'Strict', 80), await addSearch(user, 'Loose', 0)];
    const under = await addFind(user, { searchId: strict, score: 79 });
    const orphan = await addFind(user, { score: 29, status: 'opened' });
    expect((await listOf(user)).inbox).toMatchObject({ finds: [], lower: 2 });
    expect((await listOf(user, 'page=2')).inbox).toMatchObject({ finds: [], lower: 0 });
    const kept = [await addFind(user, { searchId: strict, score: 80 }), await addFind(user, { searchId: loose, score: 0 }), await addFind(user, { score: 30 }), await addFind(user, { score: 1, savedAt: new Date() }), await addFind(user, { score: 1, status: 'won' })];
    expect(new Set(await idsOf(user))).toEqual(new Set(kept));
    // Hiding is an action too, so the list of hidden finds holds each of them, whatever it scored.
    const hidden = await addFind(user, { score: 1, status: 'hidden' });
    expect(await idsOf(user, 'show=hidden')).toEqual([hidden]);
    // A score the user picks holds for every find.
    expect(new Set(await idsOf(user, 'score=70'))).toEqual(new Set([under, kept[0]]));
    expect(await idsOf(user, 'score=0')).toHaveLength(7);
    expect(await idsOf(user, 'score=0')).toContain(orphan);
  });

  it('leaves out, and counts, finds that pay under the smallest budget of their search in the same unit, and shows them when asked', async () => {
    const user = await newUser();
    const searchId = await addSearch(user, 'Logos', 40, [{ amount: 50, currency: 'USD', unit: 'design' }, { amount: 100, currency: 'USD', unit: 'month' }]);
    const low = [await addFind(user, { searchId, pays: [49.99, 'design'] }), await addFind(user, { searchId, pays: [99, 'month'], kind: 'gig' })];
    const enough = [await addFind(user, { searchId, pays: [50, 'design'] }), await addFind(user, { searchId, pays: [60, 'design'] }), await addFind(user, { searchId, pays: [1, 'hour'] }), await addFind(user, { searchId }), await addFind(user, { pays: [1, 'design'] })];
    const kept = [await addFind(user, { searchId, pays: [1, 'design'], savedAt: new Date() }), await addFind(user, { searchId, pays: [1, 'design'], status: 'won' })];
    // It scores too low as well, so showing what pays too little does not bring it.
    await addFind(user, { searchId, pays: [1, 'design'], score: 39 });
    expect(new Set(await idsOf(user))).toEqual(new Set([...enough, ...kept]));
    const good = (await listOf(user)).inbox!.finds.filter(find => (find as unknown as { goodBudget: boolean }).goodBudget).map(find => find.id);
    expect(new Set(good)).toEqual(new Set(enough.slice(0, 2)));
    expect((await listOf(user)).inbox).toMatchObject({ lower: 0, lowBudget: 2 });
    expect((await listOf(user, 'kind=gig')).inbox).toMatchObject({ finds: [], lower: 0, lowBudget: 1 });
    expect((await listOf(user, 'score=0')).inbox).toMatchObject({ lowBudget: 3 });
    expect(new Set(await idsOf(user, 'budget=low'))).toEqual(new Set(low));
    expect((await listOf(user, 'budget=low')).inbox).toMatchObject({ lowBudget: 0 });
    // A changed minimum counts for the finds that are there.
    await db().update(searches).set({ minBudgets: [{ amount: 60, currency: 'USD', unit: 'design' }] }).where(eq(searches.id, searchId));
    expect((await idsOf(user, 'budget=low')).sort()).toEqual([low[0], enough[0]].sort());
  });

  it('compares what a find pays only with a smallest budget in the same currency', async () => {
    const user = await newUser();
    const searchId = await addSearch(user, 'Logos', 40, [{ amount: 250, currency: 'BRL', unit: 'design' }, { amount: 90, currency: 'EUR', unit: 'month' }]);
    const low = [await addFind(user, { searchId, pays: [249, 'design', 'BRL'] }), await addFind(user, { searchId, pays: [89, 'month', 'EUR'] })];
    // Priced in dollars, as finds stay when their search's smallest budgets change to another currency.
    const enough = [await addFind(user, { searchId, pays: [250, 'design', 'BRL'] }), await addFind(user, { searchId, pays: [50, 'design', 'USD'] }), await addFind(user, { searchId, pays: [50, 'month', 'BRL'] })];
    expect(new Set(await idsOf(user))).toEqual(new Set(enough));
    expect(new Set(await idsOf(user, 'budget=low'))).toEqual(new Set(low));
  });

  it('counts finds that both score and pay too little when that is all there is', async () => {
    const user = await newUser();
    const searchId = await addSearch(user, 'Logos', 40, [{ amount: 50, currency: 'USD', unit: 'design' }]);
    const both = await addFind(user, { searchId, pays: [1, 'design'], score: 39 });
    expect((await listOf(user)).inbox).toMatchObject({ finds: [], lower: 0, lowBudget: 0, neither: 1 });
    expect(await idsOf(user, 'score=0&budget=low')).toEqual([both]);
    await addFind(user, { searchId });
    expect((await listOf(user)).inbox).toMatchObject({ neither: 0 });
  });

  it('lists the highest scores first when asked, the newest first of those that score the same', async () => {
    const user = await newUser();
    const at = (day: number) => new Date(Date.UTC(2026, 11, day));
    const [older, best, newer] = [await addFind(user, { score: 80, publishedAt: at(1) }), await addFind(user, { score: 95, publishedAt: at(2) }), await addFind(user, { score: 80, publishedAt: at(3) })];
    expect(await idsOf(user)).toEqual([newer, best, older]);
    expect(await idsOf(user, 'order=score')).toEqual([best, newer, older]);
    for (const [id, day] of [[older, 9], [newer, 8], [best, 7]] as const) await db().update(workspaceFinds).set({ savedAt: at(day) }).where(eq(workspaceFinds.findId, id));
    expect(await idsOf(user, 'show=saved&order=score')).toEqual([best, older, newer]);
  });

  it('keeps hidden finds and those marked as contacted out of the inbox, and lists the finds of each status and the saved ones, the last saved first', async () => {
    const user = await newUser();
    const byStatus = Object.fromEntries(await Promise.all((['new', 'opened', 'contacted', 'won', 'lost', 'hidden'] as const).map(async status => [status, await addFind(user, { status })]))) as Record<FindStatus, string>;
    const { hidden } = byStatus;
    expect(new Set(await idsOf(user))).toEqual(new Set([byStatus.new, byStatus.opened, byStatus.won, byStatus.lost]));
    for (const [status, id] of Object.entries(byStatus).filter(([status]) => !['opened', 'contacted'].includes(status))) expect(await idsOf(user, `show=${status}`)).toEqual([id]);
    await db().update(workspaceFinds).set({ savedAt: new Date(2) }).where(eq(workspaceFinds.findId, byStatus.new));
    await db().update(workspaceFinds).set({ savedAt: new Date(1) }).where(eq(workspaceFinds.findId, hidden));
    expect(await idsOf(user, 'show=saved')).toEqual([byStatus.new, hidden]);
  });

  it('narrows the list to a kind and a search', async () => {
    const user = await newUser();
    const [pools, decks] = [await addSearch(user), await addSearch(user, 'Decks')];
    const job = await addFind(user, { kind: 'job', searchId: pools });
    const request = await addFind(user, { searchId: decks });
    expect(await idsOf(user, 'kind=job')).toEqual([job]);
    expect(await idsOf(user, `search=${decks}`)).toEqual([request]);
    expect((await listOf(user, `search=${decks}&kind=job`)).inbox).toMatchObject({ finds: [], lower: 0 });
  });

  it('shows the finds of every platform together, and of each one alone', async () => {
    const user = await newUser();
    const added = await Promise.all(PLATFORM_IDS.map(async platform => ({ platform, id: await addFind(user, { platform }) })));
    expect((await idsOf(user)).toSorted()).toEqual(added.map(({ id }) => id).toSorted());
    for (const { platform, id } of added) expect([platform, await idsOf(user, `platform=${platform}`)]).toEqual([platform, [id]]);
  });

  it('counts only the picked platform’s finds that score or pay too little', async () => {
    const user = await newUser();
    const searchId = await addSearch(user, 'Logos', 40, [{ amount: 50, currency: 'USD', unit: 'design' }]);
    await addFind(user, { searchId, platform: 'linkedin', score: 39 });
    await addFind(user, { searchId, platform: 'linkedin', pays: [1, 'design'] });
    for (const score of [38, 39]) await addFind(user, { searchId, platform: 'reddit', score });
    expect((await listOf(user, 'platform=linkedin')).inbox).toMatchObject({ finds: [], lower: 1, lowBudget: 1 });
    expect((await listOf(user, 'platform=reddit')).inbox).toMatchObject({ finds: [], lower: 2, lowBudget: 0 });
    expect((await listOf(user, 'platform=x')).inbox).toMatchObject({ finds: [], lower: 0, lowBudget: 0, neither: 0 });
  });

  it('pages through every find once', async () => {
    const user = await newUser();
    const all = [];
    // All posted at once, so only their ids say which comes first.
    for (let n = 0; n < FINDS_PAGE; n += 1) all.push(await addFind(user, { publishedAt: new Date(Date.UTC(2026, 0, 1)) }));
    expect((await listOf(user)).inbox!.more).toBe(false);
    all.push(await addFind(user, { publishedAt: new Date(Date.UTC(2026, 0, 1)) }));
    const [first, second] = [(await listOf(user)).inbox!, (await listOf(user, 'page=2')).inbox!];
    expect([first.finds.length, first.more, second.more]).toEqual([FINDS_PAGE, true, false]);
    expect([...first.finds, ...second.finds].map(find => find.id)).toEqual(all.toSorted().toReversed());
  });

  it.each(['show=everything', 'kind=lead', 'platform=myspace', 'score=65', 'budget=high', 'order=oldest', 'search=1', 'page=0', 'page=1.5', 'page=10001'])('refuses %s in its address, logged', async query => {
    const user = await newUser();
    const logs = captureLogs();
    expect(await ask(loadList, user, { logs }, `/app?${query}`)).toEqual({ error: { status: 400, message: 'This address asks for a list of finds that does not exist.' } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, userId: user.id, fields: [query.split('=')[0]] }));
  });

  it('shows no finds to a member who does not own the workspace, and nothing signed out', async () => {
    const owner = await newUser();
    await addFind(owner);
    const member = await memberOf(owner);
    expect(await listOf(member)).toEqual({ email: member.email, admin: false, hosted: false, inbox: null });
    await expect(ask(loadList, undefined)).rejects.toThrow(SIGNED_OUT);
  });

  it('fails, logged, for a user who belongs to no workspace at all', async () => {
    const user = await newUser();
    await db().delete(memberships).where(eq(memberships.userId, user.id));
    const logs = captureLogs();
    expect(await ask(loadList, user, { logs })).toMatchObject({ error: { status: 500, message: 'Your account has no workspace. Contact support with the reference on this page.' } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 50, msg: 'User belongs to no workspace', userId: user.id }));
  });
});

describe('the buttons of a find in the list', () => {
  it('save, unsave, hide and unhide it, in its own workspace alone', async () => {
    const [user, other] = [await newUser(), await newUser()];
    const id = await addFind(user);
    await share(id, other);
    const logs = captureLogs();
    expect(await press(user, 'save', id, logs)).toEqual({ data: { did: 'save' } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Find changed', workspaceId: await workspaceIdOf(user), findId: id, change: 'save', found: true }));
    const { savedAt, updatedAt } = (await stored(user, id))!;
    expect(savedAt).toEqual(updatedAt);
    // Saving it again does not move it up the saved list.
    await press(user, 'save', id);
    expect(await stored(user, id)).toMatchObject({ savedAt, status: 'new' });
    expect(await press(user, 'hide', id)).toEqual({ data: { did: 'hide' } });
    expect(await stored(user, id)).toMatchObject({ savedAt, status: 'hidden' });
    expect(await press(user, 'unhide', id)).toEqual({ data: { did: 'unhide' } });
    expect(await press(user, 'unsave', id)).toEqual({ data: { did: 'unsave' } });
    expect(await stored(user, id)).toMatchObject({ savedAt: null, status: 'new' });
    expect(await stored(other, id)).toMatchObject({ savedAt: null, status: 'new' });
  });

  it.each(['opened', 'contacted', 'won', 'lost'] as const)('put a hidden find back as %s, where it stood', async status => {
    const user = await newUser();
    const id = await addFind(user, { status });
    // Hidden twice, from the list and from its page.
    await press(user, 'hide', id);
    await ask(findActions.mark, user, { id, form: { status: 'hidden', notes: 'Too far', value: '' } });
    expect(await stored(user, id)).toMatchObject({ status: 'hidden' });
    await press(user, 'unhide', id);
    expect(await stored(user, id)).toMatchObject({ status, notes: 'Too far' });
    // Unhiding one that is not hidden, as a second tab may, changes nothing.
    await ask(findActions.mark, user, { id, form: { status: 'lost', notes: '', value: '' } });
    await press(user, 'unhide', id);
    expect(await stored(user, id)).toMatchObject({ status: 'lost', statusBeforeHidden: null });
  });

  it('are refused for another workspace’s find, one that is gone, a bad id, a member and a signed-out caller', async () => {
    const owner = await newUser();
    const id = await addFind(owner);
    const [stranger, member] = [await newUser(), await memberOf(owner)];
    for (const button of ['save', 'unsave', 'hide', 'unhide'] as const) {
      const logs = captureLogs();
      expect(await press(stranger, button, id, logs)).toEqual(GONE);
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Find not changed: the workspace has no such find, or it was not marked done, or the search a mark needs is gone', workspaceId: await workspaceIdOf(stranger), findId: id, change: button }));
      expect(await press(owner, button, randomUUID())).toEqual(GONE);
      expect(await press(owner, button, 'all')).toEqual({ failure: { status: 400, data: { errors: { find: 'Pick a find from the list.' }, values: { find: 'all' } } } });
      expect(await press(member, button, id)).toEqual(NOT_OWNER);
      await expect(press(undefined, button, id)).rejects.toThrow(SIGNED_OUT);
    }
    expect(await stored(owner, id)).toMatchObject({ savedAt: null, status: 'new' });
  });
});

it('refuses to store a hidden find without where it stood, or where another stood before it was hidden', async () => {
  const user = await newUser();
  const id = await addFind(user);
  const refused: Partial<typeof workspaceFinds.$inferInsert>[] = [{ status: 'hidden' }, { status: 'hidden', statusBeforeHidden: 'hidden' }, { statusBeforeHidden: 'opened' }];
  for (const change of refused) await expect(db().update(workspaceFinds).set(change).where(eq(workspaceFinds.findId, id))).rejects.toMatchObject({ cause: { constraint: 'workspace_finds_before_hidden' } });
  expect(await stored(user, id)).toMatchObject({ status: 'new', statusBeforeHidden: null });
});

describe('a find’s page', () => {
  const open = (user: User | undefined, id: string, logs = captureLogs()) => ask(loadFind, user, { id, logs });
  const mark = (user: User | undefined, id: string, form: Record<string, string>, logs = captureLogs()) => ask(findActions.mark, user, { id, form, logs });

  it('shows the find and marks it as opened when it was new, whatever it scored, in its own workspace alone', async () => {
    const [user, other] = [await newUser(), await newUser()];
    const id = await addFind(user, { score: 5, searchId: await addSearch(user) });
    await share(id, other);
    const logs = captureLogs();
    expect(await open(user, id, logs)).toMatchObject({ data: { find: { id, score: 5, summary: 'Wants a pool.', location: 'Austin', status: 'opened', saved: false, search: 'Pools', notes: null, valueWonCents: null }, now: expect.any(Date) } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Find opened', findId: id, found: true, wasNew: true }));
    expect(await stored(user, id)).toMatchObject({ status: 'opened' });
    expect(await stored(other, id)).toMatchObject({ status: 'new' });
    const won = await addFind(user, { status: 'won' });
    expect(await open(user, won)).toMatchObject({ data: { find: { status: 'won' } } });
    expect(await stored(user, won)).toMatchObject({ status: 'won' });
  });

  it('records where it stands, the notes and the value won, and clears what is left empty', async () => {
    const user = await newUser();
    const id = await addFind(user);
    const logs = captureLogs();
    expect(await mark(user, id, { status: 'won', notes: ' Signed on Monday ', value: '$12,500.50' }, logs)).toEqual({ data: { did: 'mark' } });
    expect(await stored(user, id)).toMatchObject({ status: 'won', notes: 'Signed on Monday', valueWonCents: 1_250_050, savedAt: null });
    expect(logs.raw()).not.toMatch(/Monday|1250050|12,500/);
    // Hiding it from the list leaves them alone.
    await press(user, 'hide', id);
    expect(await stored(user, id)).toMatchObject({ status: 'hidden', notes: 'Signed on Monday', valueWonCents: 1_250_050 });
    await mark(user, id, { status: 'lost', notes: ' ', value: '' });
    expect(await stored(user, id)).toMatchObject({ status: 'lost', notes: null, valueWonCents: null });
  });

  it('names each field that is not valid, keeps what was typed, and changes nothing', async () => {
    const user = await newUser();
    const id = await addFind(user);
    const bad = { status: 'new', notes: 'a'.repeat(NOTES_LIMIT + 1), value: '-5' };
    expect(await mark(user, id, bad)).toEqual({ failure: { status: 400, data: { errors: { status: 'Pick where it stands.', notes: 'Use 5,000 characters or fewer.', value: 'Use an amount in dollars, such as 1,200 or 1200.50.' }, values: bad } } });
    expect(await stored(user, id)).toMatchObject({ status: 'new', notes: null, valueWonCents: null });
  });

  it('saves and unsaves the find', async () => {
    const user = await newUser();
    const id = await addFind(user);
    expect(await ask(findActions.save, user, { id, form: {} })).toEqual({ data: { did: 'save' } });
    expect((await stored(user, id))!.savedAt).not.toBeNull();
    expect(await ask(findActions.unsave, user, { id, form: {} })).toEqual({ data: { did: 'unsave' } });
    expect((await stored(user, id))!.savedAt).toBeNull();
  });

  it('is a 404 for another workspace’s find and an id that names none, and refused to a member and signed out', async () => {
    const owner = await newUser();
    const id = await addFind(owner);
    const [stranger, member] = [await newUser(), await memberOf(owner)];
    const form = { status: 'won', notes: '', value: '' };
    for (const [user, missing] of [
      [stranger, id],
      [owner, randomUUID()]
    ] as const) {
      expect(await open(user, missing)).toEqual(NOT_FOUND);
      expect(await mark(user, missing, form)).toEqual(GONE);
      for (const action of [findActions.save, findActions.unsave]) expect(await ask(action, user, { id: missing, form: {} })).toEqual(GONE);
    }
    expect(await open(owner, 'first')).toEqual(NOT_FOUND);
    expect(await mark(owner, 'first', form)).toEqual(NOT_FOUND);
    expect(await open(member, id)).toEqual(NOT_OWNER);
    expect(await mark(member, id, form)).toEqual(NOT_OWNER);
    for (const action of [findActions.save, findActions.unsave]) {
      expect(await ask(action, member, { id, form: {} })).toEqual(NOT_OWNER);
      await expect(ask(action, undefined, { id, form: {} })).rejects.toThrow(SIGNED_OUT);
    }
    await expect(open(undefined, id)).rejects.toThrow(SIGNED_OUT);
    await expect(mark(undefined, id, form)).rejects.toThrow(SIGNED_OUT);
    expect(await stored(owner, id)).toMatchObject({ status: 'new' });
  });
});

describe('marking a find done', () => {
  const CLIENT = { tasksPerDay: 1, hour: 9, timeZone: 'Pacific/Kiritimati', notify: false, email: false, nextAt: new Date('2460-01-01T00:00:00.000Z') };
  const addClient = async (user: User, name = 'Acme', timeZone = CLIENT.timeZone) => single(await db().insert(clients).values({ ...CLIENT, name, timeZone, workspaceId: await workspaceIdOf(user) }).returning({ id: clients.id })).id;
  const OWN = 'https://reddit.com/r/pools/comments/1/x/abc';
  const done = (user: User | undefined, id: string, form: Record<string, string> = {}, logs = captureLogs()) => ask(findActions.done, user, { id, form: { type: 'comment', client: '', link: '', ...form }, logs });
  const undo = (user: User | undefined, id: string) => ask(findActions.undo, user, { id, form: {} });
  const NOT_DONE = { failure: { status: 404, data: { errors: { form: 'That find is not marked done any more.' }, values: {} } } };
  const actionsOf = async (user: User) => db().select({ findId: actions.findId, clientId: actions.clientId, type: actions.type, doneAt: actions.doneAt, day: actions.day, ownUrl: actions.ownUrl }).from(actions).where(eq(actions.workspaceId, await workspaceIdOf(user)));
  const pageOf = async (user: User, id: string) => ((await ask(loadFind, user, { id })) as { data: { find: Record<string, unknown>; clients: unknown } }).data;

  afterEach(() => vi.useRealTimers());

  it('records what the user did, when and for which client, by the date where the client is, in its own workspace alone', async () => {
    const [user, other] = [await newUser(), await newUser()];
    const id = await addFind(user);
    await share(id, other);
    const client = await addClient(user);
    // Already the next day, and the next month, 14 hours ahead of UTC.
    const at = new Date('2027-01-31T12:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'], now: at });
    const logs = captureLogs();
    expect(await done(user, id, { type: 'bid', client, link: ` ${OWN} ` }, logs)).toEqual({ data: { did: 'done' } });
    expect(await actionsOf(user)).toEqual([{ findId: id, clientId: client, type: 'bid', doneAt: at, day: '2027-02-01', ownUrl: OWN }]);
    expect(await stored(user, id)).toMatchObject({ status: 'opened' });
    expect(logs.raw()).not.toContain('reddit.com');
    expect(await actionsOf(other)).toEqual([]);
    expect(await stored(other, id)).toMatchObject({ status: 'new' });
    expect(await pageOf(user, id)).toMatchObject({ find: { done: true, action: { type: 'bid', clientId: client, ownUrl: OWN, doneAt: at } }, clients: [{ id: client, name: 'Acme' }] });
    expect(await pageOf(other, id)).toMatchObject({ find: { done: false, action: null }, clients: [] });
  });

  it('changes what was said and keeps when it was done, with the date where its new client is, until it is undone', async () => {
    const user = await newUser();
    const [id, other] = [await addFind(user, { status: 'won' }), await addFind(user)];
    const ahead = await addClient(user);
    const behind = await addClient(user, 'Best', 'Pacific/Pago_Pago');
    const at = new Date('2027-02-01T10:30:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'], now: at });
    await done(user, id, { client: ahead });
    await done(user, other);
    vi.setSystemTime(new Date('2027-02-09T10:30:00.000Z'));
    expect(await done(user, id, { type: 'message', client: behind, link: OWN })).toEqual({ data: { did: 'done' } });
    expect(await actionsOf(user)).toContainEqual({ findId: id, clientId: behind, type: 'message', doneAt: at, day: '2027-01-31', ownUrl: OWN });
    expect(await stored(user, id)).toMatchObject({ status: 'won' });
    await done(user, id);
    expect(await actionsOf(user)).toContainEqual({ findId: id, clientId: null, type: 'comment', doneAt: at, day: null, ownUrl: null });
    expect(await undo(user, id)).toEqual({ data: { did: 'undo' } });
    expect(await actionsOf(user)).toMatchObject([{ findId: other }]);
    expect(await undo(user, id)).toEqual(NOT_DONE);
  });

  it('starts from the client the find was a sales task for, else from the one of its search', async () => {
    const user = await newUser();
    const [tasked, searching] = [await addClient(user), await addClient(user, 'Best')];
    const searchId = await addSearch(user);
    await db().update(searches).set({ clientId: searching }).where(eq(searches.id, searchId));
    const [task, found, loose] = [await addFind(user, { searchId }), await addFind(user, { searchId }), await addFind(user)];
    await db().insert(clientDays).values({ clientId: tasked, day: '2027-01-05', wanted: 1, picked: 1 });
    await db().insert(clientTasks).values({ workspaceId: await workspaceIdOf(user), findId: task, clientId: tasked, day: '2027-01-05' });
    for (const [id, forClient] of [[task, tasked], [found, searching], [loose, null]] as const) expect(await pageOf(user, id)).toMatchObject({ find: { forClient } });
  });

  it('lists done finds whatever they scored, with those marked as contacted before', async () => {
    const user = await newUser();
    const [low, contacted, won] = [await addFind(user, { score: 5, publishedAt: new Date(3) }), await addFind(user, { score: 5, status: 'contacted', publishedAt: new Date(2) }), await addFind(user, { status: 'won', publishedAt: new Date(1) })];
    await addFind(user);
    expect(await idsOf(user, 'show=done')).toEqual([contacted]);
    for (const id of [low, won]) await done(user, id);
    expect(await idsOf(user, 'show=done')).toEqual([low, contacted, won]);
    // A hidden one is in the list of hidden finds alone.
    for (const id of [low, contacted]) await press(user, 'hide', id);
    expect(await idsOf(user, 'show=done')).toEqual([won]);
    expect(await idsOf(user, 'show=hidden')).toEqual([low, contacted]);
  });

  it('leaves the inbox once it is done, whatever became of it, stays in its other lists, and comes back when that is undone', async () => {
    const user = await newUser();
    const [won, saved, open] = [await addFind(user, { status: 'won', publishedAt: new Date(3) }), await addFind(user, { savedAt: new Date(), publishedAt: new Date(2) }), await addFind(user, { publishedAt: new Date(1) })];
    // Another workspace's work on the same find leaves this one's inbox alone.
    const other = await newUser();
    await share(open, other);
    await done(other, open);
    expect(await idsOf(user)).toEqual([won, saved, open]);
    for (const id of [won, saved]) await done(user, id);
    expect(await idsOf(user)).toEqual([open]);
    expect(await idsOf(user, 'score=0')).toEqual([open]);
    expect(await idsOf(user, 'show=done')).toEqual([won, saved]);
    expect(await idsOf(user, 'show=won')).toEqual([won]);
    expect(await idsOf(user, 'show=saved')).toEqual([saved]);
    await undo(user, won);
    expect(await idsOf(user)).toEqual([won, open]);
  });

  it('names each field that is not valid, keeps what was typed, and records nothing', async () => {
    const user = await newUser();
    const id = await addFind(user);
    const bad = { type: 'shout', client: 'Acme', link: 'javascript:alert(1)' };
    expect(await done(user, id, bad)).toEqual({ failure: { status: 400, data: { errors: { type: 'Pick what you did.', client: 'Pick a client from the list.', link: 'Use the full link, starting with https://, in 2,000 characters or fewer.' }, values: bad } } });
    expect(await actionsOf(user)).toEqual([]);
  });

  it('is refused for another workspace’s client or find, one that is gone, a member and a signed-out caller', async () => {
    const owner = await newUser();
    const id = await addFind(owner);
    const [stranger, member] = [await newUser(), await memberOf(owner)];
    const theirs = await addClient(stranger);
    const logs = captureLogs();
    expect(await done(owner, id, { client: theirs, link: OWN }, logs)).toEqual({ failure: { status: 409, data: { errors: { client: 'That client is not there any more. Reload the page and pick another.' }, values: { type: 'comment', link: OWN } } } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Not marked done', findId: id, clientId: theirs, why: 'no-client' }));
    expect(await done(stranger, id)).toEqual(GONE);
    expect(await done(owner, randomUUID())).toEqual(GONE);
    expect(await done(owner, 'first')).toEqual(NOT_FOUND);
    expect(await done(member, id)).toEqual(NOT_OWNER);
    await expect(done(undefined, id)).rejects.toThrow(SIGNED_OUT);
    expect(await actionsOf(owner)).toEqual([]);
    await done(owner, id);
    expect(await undo(stranger, id)).toEqual(NOT_DONE);
    expect(await undo(member, id)).toEqual(NOT_OWNER);
    await expect(undo(undefined, id)).rejects.toThrow(SIGNED_OUT);
    expect(await actionsOf(owner)).toHaveLength(1);
  });

  it('leaves a hidden find hidden, and one that was new or contacted opened once it is unhidden', async () => {
    const user = await newUser();
    for (const status of ['new', 'contacted'] as const) {
      const id = await addFind(user, { status });
      await press(user, 'hide', id);
      await done(user, id);
      expect(await stored(user, id)).toMatchObject({ status: 'hidden', statusBeforeHidden: 'opened' });
      await press(user, 'unhide', id);
      expect(await stored(user, id)).toMatchObject({ status: 'opened' });
      await undo(user, id);
    }
    expect(await idsOf(user, 'show=done')).toEqual([]);
  });

  it('stays when its client is deleted', async () => {
    const user = await newUser();
    const id = await addFind(user);
    const client = await addClient(user);
    await done(user, id, { client });
    const day = expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/);
    expect(await deleteClient(app.connection.db, quiet(), { workspaceId: await workspaceIdOf(user), clientId: client })).toBe(true);
    expect(await actionsOf(user)).toMatchObject([{ findId: id, clientId: null, day }]);
  });
});

describe('actionForm', () => {
  const link = (value: string) => actionForm.safeParse({ type: 'post', client: '', link: value });

  it('takes any web address as it is, up to the limit', async () => {
    await fc.assert(fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), url => {
      expect(link(url)).toMatchObject({ success: true, data: { client: null, link: url } });
    }));
    const longest = `https://a.example/${'a'.repeat(LINK_LIMIT - 18)}`;
    expect(link(longest).success).toBe(true);
    expect(link(`${longest}a`).success).toBe(false);
  });

  it('takes an address in another alphabet', () => {
    expect(link('https://пример.рф/a')).toMatchObject({ success: true });
  });

  it('refuses control characters, which the database cannot hold or a browser would drop', async () => {
    await fc.assert(fc.property(fc.integer({ min: 0, max: 31 }), code => {
      expect(link(`https://a.example/${String.fromCharCode(code)}b`).success).toBe(false);
    }));
    expect(link('https://a.example/\u007fb').success).toBe(false);
  });

  it.each(['https://localhost/a', 'reddit.com/r/pools', 'data:text/html,hi', 'ftp://a.example/x', 'https://', 'mailto:a@b.example'])('refuses %s', url => {
    expect(link(url).success).toBe(false);
  });
});

describe('marking a find relevant or not', () => {
  const ratingsOf = async (user: User) => db().select({ searchId: findRatings.searchId, findId: findRatings.findId, relevant: findRatings.relevant }).from(findRatings).where(eq(findRatings.workspaceId, await workspaceIdOf(user)));
  const markOf = async (user: User, id: string) => ((await ask(loadFind, user, { id })) as { data: { find: { relevant: boolean | null } } }).data.find.relevant;
  const SEARCH_GONE = { failure: { status: 404, data: { errors: { form: 'That find, or the search that brought it, is not there any more.' }, values: {} } } };

  it('marks it for the search that brought it, in its own workspace alone, and lets the user change their mind', async () => {
    const [user, other] = [await newUser(), await newUser()];
    const [searchId] = [await addSearch(user), await addSearch(user, 'Spas')];
    const id = await addFind(user, { searchId });
    await share(id, other);
    expect(await markOf(user, id)).toBeNull();
    expect(await ask(findActions.relevant, user, { id, form: {} })).toEqual({ data: { did: 'relevant' } });
    expect(await markOf(user, id)).toBe(true);
    expect(await ask(findActions.irrelevant, user, { id, form: {} })).toEqual({ data: { did: 'irrelevant' } });
    expect(await markOf(user, id)).toBe(false);
    expect(await ratingsOf(user)).toEqual([{ searchId, findId: id, relevant: false }]);
    expect(await markOf(other, id)).toBeNull();
  });

  it('is refused once its search is deleted, for another workspace’s find, and to a member and signed out', async () => {
    const owner = await newUser();
    const searchId = await addSearch(owner);
    const id = await addFind(owner, { searchId });
    const deleted = await addSearch(owner, 'Spas');
    const orphan = await addFind(owner, { searchId: deleted });
    expect(await deleteSearch(db(), quiet(), await workspaceIdOf(owner), deleted)).toBe(true);
    const [stranger, member] = [await newUser(), await memberOf(owner)];
    for (const action of [findActions.relevant, findActions.irrelevant]) {
      expect(await ask(action, owner, { id: orphan, form: {} })).toEqual(SEARCH_GONE);
      expect(await ask(action, stranger, { id, form: {} })).toEqual(SEARCH_GONE);
      expect(await ask(action, member, { id, form: {} })).toEqual(NOT_OWNER);
      await expect(ask(action, undefined, { id, form: {} })).rejects.toThrow(SIGNED_OUT);
    }
    expect(await ratingsOf(owner)).toEqual([]);
  });
});

describe('a find’s reply idea', () => {
  const REPLY = 'Ask each builder who pulls the permit.';
  const reply = (user: User | undefined, id: string, logs = captureLogs()) => ask(findActions.reply, user, { id, form: {}, logs });
  const refused = (status: number, message: string) => ({ failure: { status, data: { errors: { form: message }, values: {} } } });
  const failing = (status: number, type: string) => claude.answer(MESSAGES_PATH, { status, headers: { 'x-should-retry': 'false' }, body: { type: 'error', error: { type, message: 'No.' } } });
  const pageOf = async (user: User, id: string) => ((await ask(loadFind, user, { id })) as { data: { find: { reply: string | null }; pastWork: string[] | null; replyCredits: number } }).data;
  const balanceOf = async (user: User) => creditBalance(db(), await workspaceIdOf(user));
  const grant = async (user: User, amount: number) => db().insert(creditEntries).values({ workspaceId: await workspaceIdOf(user), amount, reason: 'test grant' });
  /** A user whose workspace runs on its own keys, with a Claude key sealed by the given one. */
  const lifetimeUser = async (sealKey?: Buffer) => {
    const user = await newUser();
    const workspaceId = await workspaceIdOf(user);
    await db().update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, workspaceId));
    if (sealKey) await saveProviderKey(db(), quiet(), sealKey, workspaceId, 'anthropic', { apiKey: 'own-key' }, new Date());
    return user;
  };

  it('is written once for 1 credit and stays on the page, with the links to the user’s past work beside it', async () => {
    const [user, other] = [await newUser(), await newUser()];
    const id = await addFind(user);
    await share(id, other);
    await grant(user, 3);
    const portfolio = ['https://pools.example/work'];
    await saveBusiness(db(), quiet(), await workspaceIdOf(user), { industry: 'Pools', services: 'Gunite pools', rates: null, area: null, portfolio }, new Date());
    expect(await pageOf(user, id)).toMatchObject({ find: { reply: null }, pastWork: portfolio, replyCredits: 1 });
    claude.answer(MESSAGES_PATH, claudeAnswer({ reply: REPLY }));
    const before = claude.received().length;
    expect(await reply(user, id)).toEqual({ data: { reply: REPLY } });
    expect(claudeRequest(claude.received().at(-1)!).input).toMatchObject({ title: 'Need a pool builder', summary: 'Wants a pool.' });
    expect(await pageOf(user, id)).toMatchObject({ find: { reply: REPLY }, pastWork: portfolio });
    // A second tab that still shows the button gets the same one.
    expect(await reply(user, id)).toEqual({ data: { reply: REPLY } });
    expect(claude.received()).toHaveLength(before + 1);
    expect(await balanceOf(user)).toBe(2);
    expect(await pageOf(other, id)).toMatchObject({ find: { reply: null }, pastWork: null });
  });

  it('is held back with the link and marking it done, also one written before, while stealth mode locks the find', async () => {
    const user = await newUser();
    const workspaceId = await workspaceIdOf(user);
    const id = await addFind(user);
    const place = { url: 'https://www.reddit.com/r/pools/comments/1', site: 'reddit' };
    await db().update(workspaceFinds).set({ communityId: (await joinCommunities(db(), quiet(), [{ ...place, workspaceIds: [workspaceId] }]))(workspaceId, place) }).where(eq(workspaceFinds.findId, id));
    await grant(user, 2);
    claude.answer(MESSAGES_PATH, claudeAnswer({ reply: REPLY }));
    expect(await reply(user, id)).toEqual({ data: { reply: REPLY } });
    expect(await pageOf(user, id)).toMatchObject({ lock: null, find: { reply: REPLY } });
    await setStealth({ db: db(), logger: quiet(), now: new Date() }, workspaceId, true);
    const before = claude.received().length;
    const LOCKED = refused(409, 'This find is locked until you have done 9 ordinary interactions in r/pools. You have done 0.');
    expect(await pageOf(user, id)).toMatchObject({ lock: { name: 'r/pools', ratio: 9, ordinary: 0 }, find: { reply: null, url: null } });
    const listed = async () => ((await ask(loadList, user, {})) as { data: { inbox: { finds: unknown[] } } }).data.inbox.finds;
    expect(await listed()).toMatchObject([{ id, url: null, place: { name: 'r/pools', ratio: 9, ordinary: 0 } }]);
    const mark = () => ask(findActions.done, user, { id, form: { type: 'comment', client: '', link: '' } });
    expect(await mark()).toEqual(LOCKED);
    expect(await pageOf(user, id)).toMatchObject({ find: { done: false } });
    expect(await reply(user, id)).toEqual(LOCKED);
    expect(claude.received()).toHaveLength(before);
    await db().update(communities).set({ ratio: 1 }).where(eq(communities.workspaceId, workspaceId));
    const communityId = single(await db().select({ id: communities.id }).from(communities).where(eq(communities.workspaceId, workspaceId))).id;
    await markDone({ db: db(), logger: quiet(), now: new Date() }, { workspaceId, postId: await addPost(db(), { workspaceId, communityId }, 'green') }, { type: 'comment', clientId: null, ownUrl: null });
    const url = expect.stringMatching(/^https:/) as string;
    expect(await pageOf(user, id)).toMatchObject({ lock: null, find: { reply: REPLY, url, place: { ordinary: 1, ratio: 1 } } });
    expect(await listed()).toMatchObject([{ id, url }]);
    expect(await mark()).toEqual({ data: { did: 'done' } });
    // What was said of one marked done can still change, though the next find there is locked.
    expect(await mark()).toEqual({ data: { did: 'done' } });
    expect(await pageOf(user, id)).toMatchObject({ lock: null, find: { url, place: null } });
  });

  it('opens for one sales reply a set of ordinary interactions, also when two are marked done at once', async () => {
    const user = await newUser();
    const workspaceId = await workspaceIdOf(user);
    const communityId = await joinAt(db(), workspaceId);
    const [first, second] = [await addFind(user), await addFind(user)];
    await db().update(workspaceFinds).set({ communityId }).where(eq(workspaceFinds.workspaceId, workspaceId));
    await db().update(communities).set({ ratio: 1 }).where(eq(communities.id, communityId));
    await setStealth({ db: db(), logger: quiet(), now: new Date() }, workspaceId, true);
    const mark = (tx: Queryable, target: { findId: string } | { postId: string }, now: Date) => markDone({ db: tx, logger: quiet(), now }, { workspaceId, ...target }, { type: 'comment', clientId: null, ownUrl: null });
    await mark(db(), { postId: await addPost(db(), { workspaceId, communityId }, 'one') }, new Date(1));
    const replying = async (tx: Queryable) => {
      await lockCredits(tx, workspaceId);
      await mark(tx, { findId: first }, new Date(2));
    };
    const outcome = await whileHeld(db(), { first: replying, waiter: 'clientsearch-web', table: workspaces, later: () => ask(findActions.done, user, { id: second, form: { type: 'comment', client: '', link: '' } }) });
    expect(outcome).toEqual(refused(409, 'This find is locked until you have done 1 ordinary interactions in r/pools. You have done 0.'));
    expect(await db().$count(actions, eq(actions.workspaceId, workspaceId))).toBe(2);
  });

  it('stays locked for a find marked done while an ordinary interaction it needs is undone', async () => {
    const user = await newUser();
    const workspaceId = await workspaceIdOf(user);
    const communityId = await joinAt(db(), workspaceId);
    const id = await addFind(user);
    await db().update(workspaceFinds).set({ communityId }).where(eq(workspaceFinds.workspaceId, workspaceId));
    await db().update(communities).set({ ratio: 1 }).where(eq(communities.id, communityId));
    await setStealth({ db: db(), logger: quiet(), now: new Date() }, workspaceId, true);
    const postId = await addPost(db(), { workspaceId, communityId }, 'one');
    await markDone({ db: db(), logger: quiet(), now: new Date() }, { workspaceId, postId }, { type: 'comment', clientId: null, ownUrl: null });
    const outcome = await whileHeld(db(), { first: tx => undoDone(tx, quiet(), { workspaceId, postId }), waiter: 'clientsearch-web', table: workspaces, later: () => ask(findActions.done, user, { id, form: { type: 'comment', client: '', link: '' } }) });
    expect(outcome).toEqual(refused(409, 'This find is locked until you have done 1 ordinary interactions in r/pools. You have done 0.'));
    expect(await db().$count(actions, eq(actions.workspaceId, workspaceId))).toBe(0);
  });

  it('takes no credits on the user’s own Claude key', async () => {
    const user = await lifetimeUser(TEST_PROVIDER_KEY_ENCRYPTION_KEY);
    const id = await addFind(user);
    expect(await pageOf(user, id)).toMatchObject({ replyCredits: 0 });
    claude.answer(MESSAGES_PATH, claudeAnswer({ reply: REPLY }));
    expect(await reply(user, id)).toEqual({ data: { reply: REPLY } });
    expect(claude.received().at(-1)!.headers.authorization).toBe('Bearer own-key');
    expect(await balanceOf(user)).toBe(0);
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await reply(user, await addFind(user))).toEqual(refused(422, 'Claude could not write a reply idea for this find.'));
  });

  it('is given up, and its credit given back, when the user leaves before Claude answers', async () => {
    const user = await newUser();
    const id = await addFind(user);
    await grant(user, 1);
    const before = claude.received().length;
    claude.answer(MESSAGES_PATH, { ...claudeAnswer({ reply: REPLY }), delayMs: 2_000 });
    const leaving = new AbortController();
    const event = await webEvent(app.connection, '/app', { method: 'POST', token: await tokenFor(app.connection, user), form: {} });
    Object.assign(event, { params: { id }, request: new Request(event.request, { signal: leaving.signal }) });
    const asked = expect(outcomeOf(() => (findActions.reply as Run)(event as never))).rejects.toThrow();
    await vi.waitFor(() => expect(claude.received()).toHaveLength(before + 1), { timeout: 5_000, interval: 5 });
    expect(await balanceOf(user)).toBe(0);
    leaving.abort();
    await asked;
    expect(await balanceOf(user)).toBe(1);
    expect(await pageOf(user, id)).toMatchObject({ find: { reply: null } });
  });

  it('says why there is none, and takes no credit for it', async () => {
    const user = await newUser();
    const id = await addFind(user);
    const before = claude.received().length;
    expect(await reply(user, id)).toEqual(refused(409, 'You have no credits left. A reply idea takes 1.'));
    const keyless = await lifetimeUser();
    expect(await reply(keyless, await addFind(keyless))).toEqual(refused(409, 'Save your Claude key in Provider keys first.'));
    const resealed = await lifetimeUser(randomBytes(32));
    expect(await reply(resealed, await addFind(resealed))).toEqual(refused(409, 'Your Claude key does not work. Save it again in Provider keys.'));
    expect(claude.received()).toHaveLength(before);

    await grant(user, 1);
    claude.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await reply(user, id)).toEqual(refused(422, 'Claude could not write a reply idea for this find. No credit was taken.'));
    failing(529, 'overloaded_error');
    const logs = captureLogs();
    expect(await reply(user, id, logs)).toEqual(refused(503, 'Claude is busy or down. Try again in a minute.'));
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, workspaceId: await workspaceIdOf(user), status: 503, msg: 'User told why Claude gave nothing' }));
    // The user can do nothing about the app's own key, so that is an error of the app.
    failing(401, 'authentication_error');
    await expect(reply(user, id)).rejects.toThrow(ClaudeKeyRefused);
    expect(await balanceOf(user)).toBe(1);
    expect(await pageOf(user, id)).toMatchObject({ find: { reply: null } });

    await db().insert(replyIdeas).values({ workspaceId: await workspaceIdOf(user), findId: id, startedAt: new Date() });
    expect(await reply(user, id)).toEqual(refused(409, 'This reply idea is already being written. Reload the page in a minute.'));
  });

  it('is refused for another workspace’s find, one that is gone, a member and a signed-out caller', async () => {
    const owner = await newUser();
    const id = await addFind(owner);
    const [stranger, member] = [await newUser(), await memberOf(owner)];
    const before = claude.received().length;
    expect(await reply(stranger, id)).toEqual(GONE);
    expect(await reply(owner, randomUUID())).toEqual(GONE);
    expect(await reply(owner, 'first')).toEqual(NOT_FOUND);
    expect(await reply(member, id)).toEqual(NOT_OWNER);
    await expect(reply(undefined, id)).rejects.toThrow(SIGNED_OUT);
    expect(claude.received()).toHaveLength(before);
  });
});

describe('findForm', () => {
  const centsOf = (value: string) => {
    const read = findForm.safeParse({ status: 'won', notes: '', value });
    return read.success ? read.data.value : read.error.issues.map(issue => issue.message);
  };
  const NOT_DOLLARS = ['Use an amount in dollars, such as 1,200 or 1200.50.'];

  it.each([
    ['', null],
    [' 0 ', 0],
    ['1200', 120_000],
    ['1,200', 120_000],
    ['$1,200,300.5', 120_030_050],
    ['0.07', 7],
    [String(MOST_WON), MOST_WON * 100],
    [`${MOST_WON}.01`, ['Use $20,000,000 or less.']],
    ['1200,50', NOT_DOLLARS],
    ['1.200,50', NOT_DOLLARS],
    ['1,20', NOT_DOLLARS],
    ['1.005', NOT_DOLLARS],
    ['5k', NOT_DOLLARS],
    ['$', NOT_DOLLARS]
  ])('reads the value %j as %j', (value, expected) => {
    expect(centsOf(value)).toEqual(expected);
  });

  it('reads back every amount of cents exactly', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: MOST_WON * 100 }), cents => {
        expect(centsOf(`${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`)).toBe(cents);
      })
    );
  });

  it('takes notes up to their limit, counting a line break once, as the browser does', () => {
    const notes = `${'a'.repeat(NOTES_LIMIT - 2)}\nb`;
    expect(findForm.parse({ status: 'opened', notes: notes.replace('\n', '\r\n'), value: '' }).notes).toBe(notes);
  });
});
