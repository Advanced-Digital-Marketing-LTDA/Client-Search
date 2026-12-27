import { and, eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HIRES, LEAD_STATUSES, openingsAddress } from '#lib/map.js';
import type { User } from '#lib/server/auth/users.js';
import { single } from '#lib/server/db/rows.js';
import { jobs, mapSearches, memberships, openings, workspaces } from '#lib/server/db/schema.js';
import { LIMITS } from '#lib/server/limits.js';
import { LEADS_SHOWN } from '#lib/server/map/leads.js';
import { openingQuery } from '#lib/server/openings/leads.js';
import { newMapSearch } from '#lib/server/testing/businesses.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from '#lib/server/testing/claude-stand-in.js';
import { askPage, newPageOwner, type PageAsk, type PageHandler } from '#lib/server/testing/pages.js';
import { startSearchStandIn, type SearchStandIn } from '#lib/server/testing/search-stand-in.js';
import { startWebApp, type WebApp } from '#lib/server/testing/web.js';
import { actions as companyActions, load as loadCompanies } from '../instagram/searches/+page.server.js';
import { actions, load } from './+page.server.js';
import { actions as searchActions, load as loadSearches } from './searches/+page.server.js';

let app: WebApp;
let outside: SearchStandIn;
beforeAll(async () => {
  outside = await startSearchStandIn();
  app = await startWebApp({ PRISMCRAWL_API_KEY: 'crawl-app', ANTHROPIC_API_KEY: 'sk-ant-app' }, { claude: outside.origin });
});
afterAll(async () => {
  await app.close();
  await outside.close();
});

const db = () => app.connection.db;
const SIGNED_OUT = 'A guarded route ran without a session; the auth hook did not run';
const HANDLERS = [load, actions.mark, loadSearches, searchActions.suggest, searchActions.add, searchActions.run, searchActions.delete];
const wrong = (errors: Record<string, string>, status = 400) => ({ failure: { status, data: { errors } } });

const newOwner = (credits?: number) => newPageOwner(db(), credits);
const ask = (handler: PageHandler, user: User | undefined, options: Partial<Omit<PageAsk, 'user'>> = {}) => askPage(app.connection, handler, { user, path: '/app/openings', ...options });
const newSearch = (workspaceId: string, fields: Parameters<typeof newMapSearch>[2] = {}) => newMapSearch(db(), workspaceId, { source: 'jobs', kind: 'web design', businessTypes: ['brewery'], words: ['freelance web designer jobs'], country: 'us', ...fields });
const newOpening = async (workspaceId: string, title: string, fields: Partial<typeof openings.$inferInsert> = {}) =>
  single(await db().insert(openings).values({ workspaceId, key: title, title, company: 'Hops', url: 'https://jobs.example/1', hires: ['freelancer'], summary: 'A website.', seenAt: new Date(), ...fields }).returning({ id: openings.id })).id;
type Listed = { data: { leads: { id: string; title: string }[] } };
const titlesOf = async (user: User, query = '') => ((await ask(load, user, { path: `/app/openings${query}` })) as Listed).data.leads.map(({ title }) => title);

describe('the list of job openings', () => {
  it('shows each with what Claude said of it and the search that found it, the newest first, and none of another workspace', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    expect(await ask(load, user)).toMatchObject({ data: { leads: [], total: 0, more: false, searches: [] } });
    const search = await newSearch(workspaceId);
    const said = { location: 'Austin, TX', board: 'Jobs', hires: ['contractor' as const, 'agency' as const], business: 'brewery', pay: '$60', summary: 'A shop.', postedAt: new Date('2026-01-01T00:00:00Z') };
    const id = await newOpening(workspaceId, 'Designer', { ...said, searchId: search.id, createdAt: new Date('2026-01-01T00:00:00Z') });
    await newOpening(workspaceId, 'Newer', { createdAt: new Date('2026-01-02T00:00:00Z') });
    await newOpening(other.workspaceId, 'Another’s');
    expect(await ask(load, user)).toMatchObject({ data: { total: 2, more: false, searches: [{ id: search.id, name: 'web design in Austin, TX' }], leads: [{ title: 'Newer', search: null }, { id, title: 'Designer', company: 'Hops', name: 'Designer, Hops', url: 'https://jobs.example/1', status: 'new', search: 'web design in Austin, TX', ...said }] } });
  });

  it('narrows to a search, a status and who the opening is for', async () => {
    const { user, workspaceId } = await newOwner();
    const search = await newSearch(workspaceId);
    const at = (day: number) => ({ createdAt: new Date(Date.UTC(2026, 0, day)) });
    await newOpening(workspaceId, 'found', { searchId: search.id, ...at(3) });
    await newOpening(workspaceId, 'both', { hires: ['contractor', 'agency'], ...at(2) });
    await newOpening(workspaceId, 'contacted', { status: 'contacted' });
    for (const [query, titles] of [['', ['found', 'both']], [`?search=${search.id}`, ['found']], ['?hires=agency', ['both']], ['?hires=freelancer', ['found']], ['?status=contacted', ['contacted']], ['?page=2', []]] as const) expect(await titlesOf(user, query), query).toEqual(titles);
  });

  it('has every opening on one page only, also those found at the same moment', async () => {
    const { user, workspaceId } = await newOwner();
    const createdAt = new Date('2026-01-01T00:00:00Z');
    for (let at = 0; at <= LEADS_SHOWN; at += 1) await newOpening(workspaceId, `Job ${at}`, { createdAt });
    const [first, second] = [await ask(load, user), await ask(load, user, { path: '/app/openings?page=2' })] as [Listed, Listed];
    expect([first, second]).toMatchObject([{ data: { more: true } }, { data: { more: false } }]);
    expect(second.data.leads).toHaveLength(1);
    expect(new Set([first, second].flatMap(({ data }) => data.leads.map(({ id }) => id))).size).toBe(LEADS_SHOWN + 1);
  });

  it('refuses an address it does not know, someone signed out and a member who does not own the workspace', async () => {
    const { user, workspaceId } = await newOwner();
    for (const query of ['?hires=staff', '?status=won', '?search=1', '?page=0']) expect(await ask(load, user, { path: `/app/openings${query}` }), query).toMatchObject({ error: { status: 400 } });
    for (const handler of HANDLERS) await expect(ask(handler, undefined, { form: {} })).rejects.toThrow(SIGNED_OUT);
    await db().update(memberships).set({ role: 'member' }).where(eq(memberships.workspaceId, workspaceId));
    for (const handler of HANDLERS) expect(await ask(handler, user, { form: {} })).toEqual({ error: { status: 403, message: 'Only the workspace’s owner can see and change its job searches.' } });
  });

  it('has an address for each way to narrow it, which reads back the same', async () => {
    const query = fc.record({ status: fc.constantFrom(...LEAD_STATUSES), search: fc.oneof(fc.constant(''), fc.uuid()), hires: fc.constantFrom('' as const, ...HIRES), page: fc.integer({ min: 1, max: 99 }) });
    await fc.assert(fc.property(query, asked => {
      expect(openingQuery.parse(Object.fromEntries(new URL(openingsAddress(asked), 'https://app.example').searchParams))).toEqual(asked);
    }));
    expect(openingsAddress(openingQuery.parse({}))).toBe('/app/openings');
  });

  it('marks an opening, and none of another workspace', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    const id = await newOpening(workspaceId, 'Designer');
    await newOpening(workspaceId, 'Left alone');
    expect(await ask(actions.mark, user, { form: { business: id, status: 'contacted' } })).toEqual({ data: { marked: 'contacted' } });
    expect(await titlesOf(user, '?status=contacted')).toEqual(['Designer']);
    expect(await ask(actions.mark, other.user, { form: { business: id, status: 'hidden' } })).toMatchObject(wrong({ form: 'That opening is not on your list any more.' }, 404));
    expect(await ask(actions.mark, user, { form: { business: id, status: 'won' } })).toMatchObject({ failure: { status: 400 } });
    expect(await db().select({ title: openings.title }).from(openings).where(and(eq(openings.workspaceId, workspaceId), eq(openings.status, 'contacted')))).toEqual([{ title: 'Designer' }]);
  });
});

describe('job searches', () => {
  const form = { kind: ' web design ', businessTypes: 'brewery\r\n\r\n Dental clinic \r\nBREWERY', place: 'Austin, TX', country: 'us', words: 'freelance web designer jobs\r\ncontract web designer jobs' };
  const add = (user: User, fields: Partial<typeof form> = {}) => ask(searchActions.add, user, { form: { ...form, ...fields } });
  const suggest = (user: User, fields: Partial<typeof form> = {}) => ask(searchActions.suggest, user, { form: { ...form, ...fields } });
  const numbered = (what: string, many: number) => Array.from({ length: many }, (_, at) => `${what} ${at}`).join('\n');

  it('are saved and run at once, and listed, with the last country kept for the next', async () => {
    const { user } = await newOwner(6);
    expect(await ask(loadSearches, user)).toMatchObject({ data: { searches: [], left: 6, searchCredits: 3, mostSearches: 8, mostTypes: 10, country: '' } });
    expect(await add(user)).toEqual({ data: { began: 'web design in Austin, TX' } });
    const { data } = (await ask(loadSearches, user)) as { data: { searches: { id: string }[] } };
    expect(data).toMatchObject({ left: 0, country: 'us', searches: [{ kind: 'web design', place: 'Austin, TX', businessTypes: ['brewery', 'Dental clinic'], words: ['freelance web designer jobs', 'contract web designer jobs'], running: true, outcome: null }] });
    expect(await db().select().from(jobs).where(eq(jobs.kind, 'openings-search'))).toContainEqual(expect.objectContaining({ payload: { searchId: single(data.searches).id, runId: expect.any(String) }, maxAttempts: 1 }));
    expect(await add(user)).toMatchObject({ failure: { status: 409, data: { errors: { form: 'This takes up to 6 credits, more than you have left.' }, values: { kind: 'web design', businessTypes: 'brewery\nDental clinic', words: 'freelance web designer jobs\ncontract web designer jobs' } } } });
    expect(await ask(loadCompanies, user)).toMatchObject({ data: { searches: [] } });
  });

  it('are for any business when no type is given', async () => {
    const { user, workspaceId } = await newOwner(6);
    expect(await add(user, { businessTypes: '' })).toMatchObject({ data: {} });
    expect(await db().select({ types: mapSearches.businessTypes }).from(mapSearches).where(eq(mapSearches.workspaceId, workspaceId))).toEqual([{ types: [] }]);
  });

  it('are refused without a service, a place, a search or a country Google Jobs is in, and with too many or too long ones', async () => {
    const { user, workspaceId } = await newOwner(100);
    expect(await add(user, { kind: ' ', place: '', country: 'cn', words: ' ', businessTypes: numbered('type', 11) })).toMatchObject(wrong({ kind: 'Type the service you offer, such as web design.', place: 'Type a place, such as Austin, TX.', country: 'Pick the country the place is in.', words: 'Type a search, such as freelance web designer jobs.', businessTypes: 'Use 10 types or fewer.' }));
    expect(await add(user, { kind: 'a'.repeat(81), place: 'a'.repeat(121), words: 'a'.repeat(101), businessTypes: 'a'.repeat(81) })).toMatchObject(wrong({ kind: 'Use 80 characters or fewer.', place: 'Use 120 characters or fewer.', words: 'Use 100 characters or fewer for each search.', businessTypes: 'Use 80 characters or fewer for each type.' }));
    expect(await add(user, { words: numbered('search', 9) })).toMatchObject(wrong({ words: 'Use 8 searches or fewer.' }));
    expect(await db().select().from(mapSearches).where(eq(mapSearches.workspaceId, workspaceId))).toEqual([]);
  });

  it('run again and are deleted only by their own workspace, from their own page', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(100), await newOwner(100)];
    const { id } = await newSearch(workspaceId, { outcome: 'done', ranAt: new Date(), most: 30 });
    const press = (who: User, action: PageHandler) => ask(action, who, { form: { search: id } });
    for (const [who, action] of [[other.user, searchActions.run], [other.user, searchActions.delete], [user, companyActions.run], [user, companyActions.delete]] as const) expect(await press(who, action)).toMatchObject(wrong({ form: 'That search is not there any more.' }, 404));
    expect(await press(user, searchActions.run)).toEqual({ data: { began: 'web design in Austin, TX' } });
    expect(await ask(loadSearches, user)).toMatchObject({ data: { left: 97 } });
    expect(await press(user, searchActions.delete)).toEqual({ data: { deleted: true } });
    expect(await ask(loadSearches, user)).toMatchObject({ data: { left: 100, searches: [] } });
  });

  it('take searches Claude suggests, which it fills in with the rest kept as typed', async () => {
    const { user } = await newOwner();
    outside.answer(MESSAGES_PATH, claudeAnswer({ words: ['freelance designer jobs', '1099 designer jobs'] }));
    expect(await suggest(user, { country: '', words: 'mine' })).toEqual({ data: { suggested: 2, values: { kind: 'web design', businessTypes: 'brewery\nDental clinic', place: 'Austin, TX', country: '', words: 'freelance designer jobs\n1099 designer jobs' } } });
    expect(outside.received().slice(-1).map(request => claudeRequest(request).context)).toEqual([{ service: 'web design', businessTypes: ['brewery', 'Dental clinic'], place: 'Austin, TX' }]);
    expect(await suggest(user, { kind: '' })).toMatchObject(wrong({ kind: 'Type the service you offer, such as web design.' }));
    outside.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await suggest(user)).toMatchObject(wrong({ words: 'Claude could not suggest words for this service. Reword it, or write the words yourself.' }, 422));
  });

  it('need the keys of a lifetime workspace, and take no credits there', async () => {
    const { user, workspaceId } = await newOwner();
    await db().update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, workspaceId));
    expect(await add(user)).toMatchObject(wrong({ form: 'Save your PrismCrawl and Anthropic (Claude) keys in Provider keys first.' }, 409));
    expect(await ask(loadSearches, user)).toMatchObject({ data: { left: null, searchCredits: null } });
  });

  it('begin a limited number of times an hour', async () => {
    const { user } = await newOwner(0);
    for (let turn = 0; turn < LIMITS.mapSearches.max; turn += 1) expect(await add(user)).toMatchObject({ failure: { status: 409 } });
    expect(await add(user)).toMatchObject({ failure: { status: 429 } });
  });
});
