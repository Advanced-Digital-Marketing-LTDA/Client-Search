import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LEAD_STATUSES, leadsAddress, type WebsiteKind } from '#lib/map.js';
import { createUser, type User } from '#lib/server/auth/users.js';
import { single } from '#lib/server/db/rows.js';
import { businesses, creditEntries, jobs, mapSearches, memberships, providerKeys, workspaceBusinesses, workspaces } from '#lib/server/db/schema.js';
import { LIMITS } from '#lib/server/limits.js';
import { LEADS_SHOWN, leadQuery } from '#lib/server/map/leads.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { newLead, newMapSearch } from '#lib/server/testing/businesses.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type Outcome, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';
import { actions as searchActions, load as loadSearches } from './searches/+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp({ GOOGLE_MAPS_API_KEY: 'maps-app' });
});
afterAll(() => app.close());

const db = () => app.connection.db;
const SIGNED_OUT = 'A guarded route ran without a session; the auth hook did not run';
const NOT_OWNER = { error: { status: 403, message: 'Only the workspace’s owner can see and change its map searches.' } };

async function newOwner(credits = 0) {
  const user = await createUser(db(), captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  const { workspaceId } = single(await db().select({ workspaceId: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)));
  if (credits > 0) await db().insert(creditEntries).values({ workspaceId, amount: credits, reason: 'test grant' });
  return { user, workspaceId };
}
async function ask(handler: unknown, user: User | undefined, { form, path = '/app/map' }: { form?: Record<string, string>; path?: string } = {}): Promise<Outcome> {
  const event = await webEvent(app.connection, path, { method: form ? 'POST' : 'GET', token: user && (await tokenFor(app.connection, user)), form });
  return outcomeOf(() => (handler as (event: never) => unknown)(event as never));
}
const newSearch = (workspaceId: string, fields?: Parameters<typeof newMapSearch>[2]) => newMapSearch(db(), workspaceId, fields);
const newOne = async (workspaceId: string, name: string, fields: Parameters<typeof newLead>[2] = {}, lead?: Parameters<typeof newLead>[3]) => (await newLead(db(), workspaceId, { name, ...fields }, lead)).id;
type Listed = { data: { leads: { name: string }[]; total: number; more: boolean; query: Record<string, unknown> } };
const listed = async (user: User, query = '') => ((await ask(load, user, { path: `/app/map${query}` })) as Listed).data;
const namesOf = async (user: User, query = '') => (await listed(user, query)).leads.map(({ name }) => name);

describe('the list of businesses', () => {
  it('shows each open business without a website of its own, those with the most reviews first', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    expect(await listed(user)).toMatchObject({ leads: [], total: 0, more: false, searches: [] });
    const search = await newSearch(workspaceId);
    const id = await newOne(workspaceId, 'Joe’s', { sourceId: 'place 1&x', category: 'Plumber', address: '1 A St', phone: '+1 512', rating: 4.5, reviews: 9 }, { searchId: search.id });
    await newOne(workspaceId, 'Ann’s', { websiteKind: 'page', website: 'https://facebook.com/ann', reviews: 20 });
    await newOne(workspaceId, 'Own site', { websiteKind: 'own', website: 'https://own.example/', reviews: 30 });
    await newOne(workspaceId, 'Closed', { closed: true });
    await newOne(other.workspaceId, 'Another’s');
    // A search of another workspace is never named here.
    await newOne(workspaceId, 'Stray', {}, { searchId: (await newSearch(other.workspaceId)).id, status: 'contacted' });
    expect((await listed(user, '?status=contacted')).leads).toMatchObject([{ name: 'Stray', search: null }]);
    const { leads, ...rest } = await listed(user);
    expect(rest).toMatchObject({ total: 2, more: false, searches: [{ id: search.id, name: 'plumbers in Austin, TX' }] });
    expect(leads).toMatchObject([
      { name: 'Ann’s', website: 'https://facebook.com/ann' },
      { id, name: 'Joe’s', category: 'Plumber', address: '1 A St', phone: '+1 512', rating: 4.5, reviews: 9, website: null, status: 'new', search: 'plumbers in Austin, TX', mapUrl: 'https://www.google.com/maps/search/?api=1&query=Joe%E2%80%99s&query_place_id=place+1%26x' }
    ]);
  });

  it('narrows to a website kind, a search, a status, a phone and a number of reviews', async () => {
    const { user, workspaceId } = await newOwner();
    const search = await newSearch(workspaceId);
    await newOne(workspaceId, 'none', { reviews: 4 }, { searchId: search.id });
    await newOne(workspaceId, 'page', { websiteKind: 'page', website: 'https://facebook.com/a', reviews: 3, phone: '1' });
    await newOne(workspaceId, 'own', { websiteKind: 'own', website: 'https://own.example/', reviews: 2 });
    await newOne(workspaceId, 'contacted', { reviews: 1 }, { status: 'contacted' });
    await newOne(workspaceId, 'hidden', {}, { status: 'hidden' });
    const expected: [string, string[]][] = [
      ['', ['none', 'page']],
      ['?website=none', ['none']],
      ['?website=page', ['page']],
      ['?website=own', ['own']],
      ['?status=contacted', ['contacted']],
      ['?status=hidden', ['hidden']],
      [`?search=${search.id}`, ['none']],
      [`?search=${randomUUID()}`, []],
      ['?phone=1', ['page']],
      ['?reviews=4', ['none']]
    ];
    for (const [query, names] of expected) expect(await namesOf(user, query), query).toEqual(names);
  });

  it('comes in pages', async () => {
    const { user, workspaceId } = await newOwner();
    const rows = await db().insert(businesses).values(Array.from({ length: LEADS_SHOWN + 1 }, (_, reviews) => ({ source: 'google' as const, sourceId: randomUUID(), name: String(reviews), websiteKind: 'none' as WebsiteKind, reviews, closed: false, fetchedAt: new Date() }))).returning({ businessId: businesses.id });
    await db().insert(workspaceBusinesses).values(rows.map(row => ({ workspaceId, ...row })));
    const first = await listed(user);
    expect(first).toMatchObject({ total: LEADS_SHOWN + 1, more: true });
    expect(first.leads.map(({ name }) => name)).toEqual(Array.from({ length: LEADS_SHOWN }, (_, at) => String(LEADS_SHOWN - at)));
    expect(await listed(user, '?page=2')).toMatchObject({ leads: [{ name: '0' }], more: false });
  });

  it('refuses an address it does not know, someone signed out and a member who does not own the workspace', async () => {
    const { user, workspaceId } = await newOwner();
    for (const query of ['?website=x', '?status=won', '?search=1', '?reviews=-1', '?page=0', '?phone=2']) expect(await ask(load, user, { path: `/app/map${query}` }), query).toMatchObject({ error: { status: 400 } });
    for (const handler of [load, actions.mark, loadSearches, searchActions.add, searchActions.run, searchActions.delete]) {
      await expect(ask(handler, undefined, { form: {} })).rejects.toThrow(SIGNED_OUT);
    }
    await db().update(memberships).set({ role: 'member' }).where(eq(memberships.workspaceId, workspaceId));
    for (const handler of [load, actions.mark, loadSearches, searchActions.add, searchActions.run, searchActions.delete]) expect(await ask(handler, user, { form: {} })).toEqual(NOT_OWNER);
  });

  it('has an address for each way to narrow it, which reads back the same', async () => {
    const query = fc.record({ website: fc.constantFrom('without', 'none', 'page', 'own'), status: fc.constantFrom(...LEAD_STATUSES), search: fc.oneof(fc.constant(''), fc.uuid()), reviews: fc.nat(1_000), phone: fc.constantFrom('', '1'), page: fc.integer({ min: 1, max: 99 }) });
    await fc.assert(fc.property(query, asked => {
      expect(leadQuery.parse(Object.fromEntries(new URL(leadsAddress(asked as never), 'https://app.example').searchParams))).toEqual(asked);
    }));
    expect(leadsAddress(leadQuery.parse({}))).toBe('/app/map');
    expect(leadsAddress(leadQuery.parse({ page: 2 }), 'mark')).toBe('/app/map?%2Fmark=&page=2');
  });
});

describe('marking a business', () => {
  const mark = (user: User, business: string, status: string) => ask(actions.mark, user, { form: { business, status } });
  it('moves it to the list of where it stands', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    const id = await newOne(workspaceId, 'Joe’s');
    await db().insert(workspaceBusinesses).values({ workspaceId: other.workspaceId, businessId: id });
    for (const status of ['contacted', 'hidden', 'new'] as const) {
      expect(await mark(user, id, status)).toEqual({ data: { marked: status } });
      expect(await namesOf(user, `?status=${status}`)).toEqual(['Joe’s']);
      expect(await namesOf(other.user)).toEqual(['Joe’s']);
    }
  });
  it('refuses one the workspace does not have and a form that names none', async () => {
    const [{ user }, other] = [await newOwner(), await newOwner()];
    const id = await newOne(other.workspaceId, 'Another’s');
    expect(await mark(user, id, 'hidden')).toMatchObject({ failure: { status: 404, data: { errors: { form: 'That business is not on your list any more.' } } } });
    expect(await namesOf(other.user)).toEqual(['Another’s']);
    expect(await mark(user, 'x', 'won')).toMatchObject({ failure: { status: 400, data: { errors: { business: 'Pick a business from the list.', status: 'Pick where you stand with it.' } } } });
  });
});

describe('map searches', () => {
  const form = { kind: ' plumbers ', place: 'Austin, TX', most: '100' };
  const add = (user: User, fields: Partial<typeof form> = {}) => ask(searchActions.add, user, { form: { ...form, ...fields } });
  const searchesOf = async (user: User) => ((await ask(loadSearches, user)) as { data: { searches: { id: string }[]; hosted: boolean } }).data;

  it('are saved and run at once, and listed with how they went', async () => {
    const { user, workspaceId } = await newOwner(180);
    expect(await add(user)).toEqual({ data: { began: 'plumbers in Austin, TX' } });
    const { searches, ...rest } = await searchesOf(user);
    expect(rest).toEqual({ left: 0, choices: [{ most: 100, credits: 180 }, { most: 200, credits: 355 }, { most: 500, credits: 880 }, { most: 1_000, credits: 1_755 }] });
    expect(searches).toMatchObject([{ kind: 'plumbers', place: 'Austin, TX', most: 100, running: true, outcome: null }]);
    expect(await db().select().from(jobs).where(eq(jobs.kind, 'map-search'))).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ searchId: single(searches).id }), maxAttempts: 1 }));
    expect(await add(user)).toMatchObject({ failure: { status: 409, data: { errors: { form: 'This takes up to 180 credits, more than you have left.' }, values: { ...form, kind: 'plumbers' } } } });
    expect(await db().select().from(mapSearches).where(eq(mapSearches.workspaceId, workspaceId))).toHaveLength(1);
  });

  it('are refused without a kind, a place or a number from the list', async () => {
    const { user } = await newOwner(10_000);
    expect(await add(user, { kind: ' ', place: 'x'.repeat(101), most: '5' })).toMatchObject({ failure: { status: 400, data: { errors: { kind: 'Type a kind of business, such as plumbers.', place: 'Use 100 characters or fewer.', most: 'Pick how many businesses to get.' } } } });
    expect((await searchesOf(user)).searches).toEqual([]);
  });

  it('run again and are deleted only by their own workspace', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(10_000), await newOwner(10_000)];
    const { id } = await newSearch(workspaceId, { outcome: 'more', ranAt: new Date() });
    const { run, delete: remove } = searchActions;
    const press = (who: User, action: unknown, search = id) => ask(action, who, { form: { search } });
    const gone = { failure: { status: 404, data: { errors: { form: 'That search is not there any more.' } } } };
    expect(await press(other.user, run)).toMatchObject(gone);
    expect(await press(other.user, remove)).toMatchObject(gone);
    expect(await press(user, run, 'x')).toMatchObject({ failure: { status: 400, data: { errors: { search: 'Pick a search from the list.' } } } });
    expect(await press(user, run)).toEqual({ data: { began: 'plumbers in Austin, TX' } });
    expect(await press(user, run)).toMatchObject({ failure: { status: 409, data: { errors: { form: 'This search is still running.' } } } });
    expect(await press(user, remove)).toEqual({ data: { deleted: true } });
    expect((await searchesOf(user)).searches).toEqual([]);
    expect(await press(user, remove)).toMatchObject(gone);
  });

  it('need a Google Maps key of its own on the lifetime plan, and show no credits there', async () => {
    const { user, workspaceId } = await newOwner();
    await db().update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, workspaceId));
    expect(await searchesOf(user)).toMatchObject({ left: null, choices: [100, 200, 500, 1_000].map(most => ({ most, credits: null })) });
    expect(await add(user)).toMatchObject({ failure: { status: 409, data: { errors: { form: 'Save your Google Maps key in Provider keys first.' } } } });
    await db().insert(providerKeys).values({ workspaceId, provider: 'googlemaps', sealed: Buffer.from('sealed with another key'), savedAt: new Date() });
    expect(await add(user)).toMatchObject({ failure: { status: 409, data: { errors: { form: 'Your Google Maps key does not work. Save it again in Provider keys.' }, values: { ...form, kind: 'plumbers' } } } });
  });

  it('begin a limited number of times an hour', async () => {
    const { user } = await newOwner();
    for (let turn = 0; turn < LIMITS.mapSearches.max; turn += 1) expect(await add(user)).toMatchObject({ failure: { status: 409 } });
    expect(await add(user)).toMatchObject({ failure: { status: 429 } });
    expect(await ask(searchActions.run, user, { form: { search: randomUUID() } })).toMatchObject({ failure: { status: 429 } });
  });
});
