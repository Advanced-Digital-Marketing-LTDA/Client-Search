import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { companiesAddress, LEAD_STATUSES } from '#lib/map.js';
import { createUser, type User } from '#lib/server/auth/users.js';
import { single } from '#lib/server/db/rows.js';
import { creditEntries, jobs, mapSearches, memberships, providerKeys, workspaceBusinesses, workspaces } from '#lib/server/db/schema.js';
import { companyQuery } from '#lib/server/instagram/leads.js';
import { LIMITS } from '#lib/server/limits.js';
import { LEADS_SHOWN } from '#lib/server/map/leads.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { newLead, newMapSearch } from '#lib/server/testing/businesses.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from '#lib/server/testing/claude-stand-in.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '#lib/server/testing/search-stand-in.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type Outcome, type WebApp } from '#lib/server/testing/web.js';
import { load as loadMap } from '../map/+page.server.js';
import { load as loadMapSearches } from '../map/searches/+page.server.js';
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
const NOT_OWNER = { error: { status: 403, message: 'Only the workspace’s owner can see and change its Instagram searches.' } };
const HANDLERS = [load, actions.mark, loadSearches, searchActions.suggest, searchActions.add, searchActions.run, searchActions.delete];

async function newOwner(credits = 0) {
  const user = await createUser(db(), captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  const { workspaceId } = single(await db().select({ workspaceId: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)));
  if (credits > 0) await db().insert(creditEntries).values({ workspaceId, amount: credits, reason: 'test grant' });
  return { user, workspaceId };
}
async function ask(handler: unknown, user: User | undefined, { form, path = '/app/instagram' }: { form?: Record<string, string>; path?: string } = {}): Promise<Outcome> {
  const event = await webEvent(app.connection, path, { method: form ? 'POST' : 'GET', token: user && (await tokenFor(app.connection, user)), form });
  return outcomeOf(() => (handler as (event: never) => unknown)(event as never));
}
const newSearch = (workspaceId: string, fields: Parameters<typeof newMapSearch>[2] = {}) => newMapSearch(db(), workspaceId, { source: 'instagram', kind: 'print shop', words: ['dtf'], country: 'us', ...fields });
const newCompany = async (workspaceId: string, name: string, fields: Parameters<typeof newLead>[2] = {}, lead?: Parameters<typeof newLead>[3]) => (await newLead(db(), workspaceId, { source: 'instagram', name, ...fields }, lead)).id;
type Listed = { data: { leads: { id: string; name: string }[] } };
const namesOf = async (user: User, query = '') => ((await ask(load, user, { path: `/app/instagram${query}` })) as Listed).data.leads.map(({ name }) => name);

describe('the list of companies on Instagram', () => {
  it('shows each with its profile and contact details, the newest first, apart from the businesses on the map', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    expect(await ask(load, user)).toMatchObject({ data: { leads: [], total: 0, more: false, searches: [] } });
    const search = await newSearch(workspaceId);
    const id = await newCompany(workspaceId, 'Kong', { sourceId: `k.ong_${randomUUID().slice(0, 8)}`, city: 'Austin', phone: '+1 512', email: 'hi@kong.example' }, { searchId: search.id, createdAt: new Date('2026-01-01T00:00:00Z') });
    await newCompany(workspaceId, 'Newer', {}, { createdAt: new Date('2026-01-02T00:00:00Z') });
    await newCompany(other.workspaceId, 'Another’s');
    await newLead(db(), workspaceId, { name: 'On the map' });
    const { data } = (await ask(load, user)) as { data: { leads: { handle: string }[] } };
    expect(data).toMatchObject({ total: 2, more: false, searches: [{ id: search.id, name: 'print shop in Austin, TX' }], leads: [{ name: 'Newer', search: null }, { id, name: 'Kong', city: 'Austin', phone: '+1 512', email: 'hi@kong.example', status: 'new', search: 'print shop in Austin, TX' }] });
    expect(data.leads[1]).toMatchObject({ profileUrl: `https://www.instagram.com/${data.leads[1]!.handle}/` });
    expect(await ask(loadMap, user)).toMatchObject({ data: { leads: [{ name: 'On the map' }], total: 1, searches: [] } });
    expect(await ask(loadMapSearches, user)).toMatchObject({ data: { searches: [] } });
  });

  it('narrows to a search, a status and a contact detail', async () => {
    const { user, workspaceId } = await newOwner();
    const search = await newSearch(workspaceId);
    const at = (day: number) => ({ createdAt: new Date(Date.UTC(2026, 0, day)) });
    await newCompany(workspaceId, 'found', {}, { searchId: search.id, ...at(3) });
    await newCompany(workspaceId, 'phone', { phone: '1' }, at(2));
    await newCompany(workspaceId, 'email', { email: 'a@b.example' }, at(1));
    await newCompany(workspaceId, 'contacted', {}, { status: 'contacted' });
    for (const [query, names] of [['', ['found', 'phone', 'email']], [`?search=${search.id}`, ['found']], ['?contact=phone', ['phone']], ['?contact=email', ['email']], ['?status=contacted', ['contacted']], ['?page=2', []]] as const) expect(await namesOf(user, query), query).toEqual(names);
  });

  it('has every company on one page only, also those found at the same moment', async () => {
    const { user, workspaceId } = await newOwner();
    const createdAt = new Date('2026-01-01T00:00:00Z');
    const names = Array.from({ length: LEADS_SHOWN + 1 }, (_, at) => `Shop ${at}`);
    for (const name of names) await newCompany(workspaceId, name, {}, { createdAt });
    const [first, second] = [await ask(load, user), await ask(load, user, { path: '/app/instagram?page=2' })] as [Listed, Listed];
    expect([first, second]).toMatchObject([{ data: { more: true } }, { data: { more: false } }]);
    const ids = [first, second].flatMap(({ data }) => data.leads.map(({ id }) => id));
    expect(ids).toHaveLength(names.length);
    expect(ids).toEqual([...new Set(ids)].toSorted());
  });

  it('refuses an address it does not know, someone signed out and a member who does not own the workspace', async () => {
    const { user, workspaceId } = await newOwner();
    for (const query of ['?contact=x', '?status=won', '?search=1', '?page=0']) expect(await ask(load, user, { path: `/app/instagram${query}` }), query).toMatchObject({ error: { status: 400 } });
    for (const handler of HANDLERS) await expect(ask(handler, undefined, { form: {} })).rejects.toThrow(SIGNED_OUT);
    await db().update(memberships).set({ role: 'member' }).where(eq(memberships.workspaceId, workspaceId));
    for (const handler of HANDLERS) expect(await ask(handler, user, { form: {} })).toEqual(NOT_OWNER);
  });

  it('has an address for each way to narrow it, which reads back the same', () => {
    const query = fc.record({ status: fc.constantFrom(...LEAD_STATUSES), search: fc.oneof(fc.constant(''), fc.uuid()), contact: fc.constantFrom('' as const, 'phone' as const, 'email' as const), page: fc.integer({ min: 1, max: 99 }) });
    fc.assert(fc.property(query, asked => {
      expect(companyQuery.parse(Object.fromEntries(new URL(companiesAddress(asked), 'https://app.example').searchParams))).toEqual(asked);
    }));
    expect(companiesAddress(companyQuery.parse({}))).toBe('/app/instagram');
  });

  it('marks a company, and none of another workspace', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    const id = await newCompany(workspaceId, 'Kong');
    expect(await ask(actions.mark, user, { form: { business: id, status: 'contacted' } })).toEqual({ data: { marked: 'contacted' } });
    expect(await namesOf(user, '?status=contacted')).toEqual(['Kong']);
    expect(await ask(actions.mark, other.user, { form: { business: id, status: 'hidden' } })).toMatchObject({ failure: { status: 404 } });
    expect(await db().select({ status: workspaceBusinesses.status }).from(workspaceBusinesses).where(eq(workspaceBusinesses.workspaceId, workspaceId))).toEqual([{ status: 'contacted' }]);
  });
});

describe('Instagram searches', () => {
  const form = { kind: ' print shop ', place: 'Austin, TX', country: 'us', words: 'dtf\r\n\r\n Silk screen \r\nDTF' };
  const add = (user: User, fields: Partial<typeof form> = {}) => ask(searchActions.add, user, { form: { ...form, ...fields } });
  const suggest = (user: User, fields: Partial<typeof form> = {}) => ask(searchActions.suggest, user, { form: { ...form, ...fields } });
  const wrong = (errors: Record<string, string>, status = 400) => ({ failure: { status, data: { errors } } });

  it('are saved and run at once, and listed, with the last country kept for the next', async () => {
    const { user } = await newOwner(9);
    expect(await ask(loadSearches, user)).toMatchObject({ data: { searches: [], left: 9, wordCredits: 3, mostWords: 7, country: '' } });
    expect(await add(user)).toEqual({ data: { began: 'print shop in Austin, TX' } });
    const { data } = (await ask(loadSearches, user)) as { data: { searches: { id: string }[] } };
    expect(data).toMatchObject({ left: 0, country: 'us', searches: [{ kind: 'print shop', place: 'Austin, TX', words: ['dtf', 'Silk screen'], running: true, outcome: null }] });
    expect(await db().select().from(jobs).where(eq(jobs.kind, 'instagram-search'))).toContainEqual(expect.objectContaining({ payload: { searchId: data.searches[0]!.id, runId: expect.any(String) }, maxAttempts: 1 }));
    expect(await add(user)).toMatchObject({ failure: { status: 409, data: { errors: { form: 'This takes up to 9 credits, more than you have left.' }, values: { kind: 'print shop', words: 'dtf\nSilk screen' } } } });
  });

  it('are refused without a kind, a place or a country, and with too many or too long words', async () => {
    const { user, workspaceId } = await newOwner(100);
    expect(await add(user, { kind: ' ', place: '', country: 'uk', words: Array.from({ length: 8 }, (_, at) => `word ${at}`).join('\n') })).toMatchObject(wrong({ kind: 'Type a kind of company, such as print shop.', place: 'Type a place, such as Austin, TX.', country: 'Pick the country the place is in.', words: 'Use 7 other words or fewer.' }));
    expect(await add(user, { kind: 'a'.repeat(81), place: 'a'.repeat(121), words: 'a'.repeat(81) })).toMatchObject(wrong({ kind: 'Use 80 characters or fewer.', place: 'Use 120 characters or fewer.', words: 'Use 80 characters or fewer for each word.' }));
    expect(await db().select().from(mapSearches).where(eq(mapSearches.workspaceId, workspaceId))).toEqual([]);
  });

  it('run again and are deleted only by their own workspace', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(100), await newOwner(100)];
    const { id } = await newSearch(workspaceId, { outcome: 'done', ranAt: new Date(), most: 60 });
    const press = (who: User, action: 'run' | 'delete') => ask(searchActions[action], who, { form: { search: id } });
    for (const action of ['run', 'delete'] as const) expect(await press(other.user, action)).toMatchObject(wrong({ form: 'That search is not there any more.' }, 404));
    expect(await press(user, 'run')).toEqual({ data: { began: 'print shop in Austin, TX' } });
    expect(await ask(loadSearches, user)).toMatchObject({ data: { left: 94 } });
    expect(await press(user, 'delete')).toEqual({ data: { deleted: true } });
    expect(await ask(loadSearches, user)).toMatchObject({ data: { left: 100, searches: [] } });
  });

  it('take other words Claude suggests, which it fills in with the rest kept as typed', async () => {
    const { user, workspaceId } = await newOwner();
    outside.answer(MESSAGES_PATH, claudeAnswer({ words: ['DTF', 'silk', 'Print Shop'] }));
    expect(await suggest(user, { country: '', words: 'mine' })).toEqual({ data: { suggested: 2, values: { kind: 'print shop', place: 'Austin, TX', country: '', words: 'DTF\nsilk' } } });
    expect(claudeRequest(outside.received().at(-1)!).context).toEqual({ kind: 'print shop', place: 'Austin, TX' });
    expect(await suggest(user, { kind: '' })).toMatchObject({ failure: { status: 400, data: { errors: { kind: 'Type a kind of company, such as print shop.' }, values: { words: form.words } } } });
    expect(await db().select().from(mapSearches).where(eq(mapSearches.workspaceId, workspaceId))).toEqual([]);
  });

  it('say what to do when Claude suggests none', async () => {
    const { user, workspaceId } = await newOwner();
    outside.answer(MESSAGES_PATH, claudeAnswer('', { stop_reason: 'refusal' }));
    expect(await suggest(user)).toMatchObject(wrong({ words: 'Claude could not suggest words for this kind of company. Reword it, or write the words yourself.' }, 422));
    for (let turn = 0; turn < 3; turn += 1) outside.answer(MESSAGES_PATH, claudeAnswer({ words: [] }));
    expect(await suggest(user)).toMatchObject(wrong({ words: 'Claude’s words could not be used. Try again, or write them yourself.' }, 503));
    await db().update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, workspaceId));
    expect(await suggest(user)).toMatchObject(wrong({ words: 'Save your Claude key in Provider keys first.' }, 409));
    expect(await add(user)).toMatchObject(wrong({ form: 'Save your PrismCrawl and Anthropic (Claude) keys in Provider keys first.' }, 409));
    const unreadable = { workspaceId, sealed: Buffer.from('sealed with another key'), savedAt: new Date() };
    await db().insert(providerKeys).values({ ...unreadable, provider: 'anthropic' });
    expect(await add(user)).toMatchObject(wrong({ form: 'Save your PrismCrawl key in Provider keys first.' }, 409));
    await db().insert(providerKeys).values({ ...unreadable, provider: 'prismcrawl' });
    expect(await add(user)).toMatchObject(wrong({ form: 'Your PrismCrawl and Anthropic (Claude) keys do not work. Save them again in Provider keys.' }, 409));
    expect(await ask(loadSearches, user)).toMatchObject({ data: { left: null, wordCredits: null } });
  });

  it('begin, and are suggested words, a limited number of times an hour', async () => {
    const { user, workspaceId } = await newOwner();
    await db().update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, workspaceId));
    for (let turn = 0; turn < LIMITS.drafts.max; turn += 1) expect(await suggest(user)).toMatchObject({ failure: { status: 409 } });
    expect(await suggest(user)).toMatchObject({ failure: { status: 429 } });
    for (let turn = 0; turn < LIMITS.mapSearches.max; turn += 1) expect(await add(user)).toMatchObject({ failure: { status: 409 } });
    expect(await add(user)).toMatchObject({ failure: { status: 429 } });
  });
});
