import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listingsAddress, LISTING_DAYS, LEAD_STATUSES } from '#lib/map.js';
import type { User } from '#lib/server/auth/users.js';
import { single } from '#lib/server/db/rows.js';
import { mapWatches, memberships, notifications, telegramChats, websites, workspaceBusinesses, workspaces } from '#lib/server/db/schema.js';
import { LIMITS } from '#lib/server/limits.js';
import { listingQuery } from '#lib/server/map/listings.js';
import { DAY_MS } from '#lib/server/search/window.js';
import { newLead, newMapSearch } from '#lib/server/testing/businesses.js';
import { askPage, newPageOwner, type PageAsk, type PageHandler } from '#lib/server/testing/pages.js';
import { startWebApp, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp({ GOOGLE_MAPS_API_KEY: 'maps' });
});
afterAll(() => app.close());

const db = () => app.connection.db;
const newOwner = (credits?: number) => newPageOwner(db(), credits);
const ask = (handler: PageHandler, user: User | undefined, options: Partial<Omit<PageAsk, 'user'>> = {}) => askPage(app.connection, handler, { user, path: '/app/map/new', ...options });
type Listed = { data: { leads: { name: string }[]; total: number; watches: { id: string; watch: Record<string, unknown> | null; emailFailedAt: Date | null }[]; reachable: boolean; left: number | null; choices: unknown[] } };
const listed = async (user: User, query = '') => ((await ask(load, user, { path: `/app/map/new${query}` })) as Listed).data;
const namesOf = async (user: User, query = '') => (await listed(user, query)).leads.map(({ name }) => name);
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS + 60_000);
const newListing = (workspaceId: string, name: string, days: number, { lead, ...fields }: Parameters<typeof newLead>[2] & { lead?: Parameters<typeof newLead>[3] } = {}) => newLead(db(), workspaceId, { name, ...fields }, { listedAt: daysAgo(days), ...lead });
const watchOf = async (searchId: string) => (await db().select().from(mapWatches).where(eq(mapWatches.searchId, searchId)))[0];

describe('the list of new listings', () => {
  it('shows what was new on the map, the newest first, and nothing else', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    const search = await newMapSearch(db(), workspaceId);
    await newListing(workspaceId, 'Week', 7);
    await newListing(workspaceId, 'Today', 0, { opening: true, sourceId: 'place-new', lead: { searchId: search.id } });
    await newLead(db(), workspaceId, { name: 'Was there' });
    await newListing(workspaceId, 'Closed', 1, { closed: true });
    await newListing(other.workspaceId, 'Another’s', 1);
    const { leads, ...rest } = await listed(user);
    expect(leads.map(({ name }) => name)).toEqual(['Today', 'Week']);
    expect(leads[0]).toMatchObject({ opening: true, search: 'plumbers in Austin, TX', status: 'new', listedAt: expect.any(Date), mapUrl: expect.stringContaining('query_place_id=place-new') });
    expect(rest).toMatchObject({ total: 2, more: false, watches: [{ id: search.id, watch: null }], takes: { place: 5, listing: 20 } });
  });

  it('narrows to a span of days, what is on the web, a search, a status and a phone', async () => {
    const { user, workspaceId } = await newOwner();
    const search = await newMapSearch(db(), workspaceId);
    const own = (homepage: string) => ({ website: homepage, websiteKind: 'own' as const });
    await db().insert(websites).values([['bad', 50], ['good', 49]].map(([name, score]) => ({ homepage: `https://${name}-${workspaceId}.example.com/`, state: 'scored' as const, score: score as number, reasons: [], desktop: Buffer.from('a'), phone: Buffer.from('b'), checkedAt: new Date() })));
    await newListing(workspaceId, 'none', 1, { phone: '1' });
    await newListing(workspaceId, 'page', 7, { website: 'https://facebook.com/x', websiteKind: 'page' });
    await newListing(workspaceId, 'bad', 30, { ...own(`https://bad-${workspaceId}.example.com/`), lead: { searchId: search.id } });
    await newListing(workspaceId, 'good', 90, own(`https://good-${workspaceId}.example.com/`));
    await newListing(workspaceId, 'last year', 365);
    await newListing(workspaceId, 'long ago', 400);
    await newListing(workspaceId, 'contacted', 1, { lead: { status: 'contacted' } });
    const expected: [string, string[]][] = [
      ['', ['none', 'page', 'bad']],
      ['?days=7', ['none', 'page']],
      ['?days=90', ['none', 'page', 'bad', 'good']],
      ['?days=365', ['none', 'page', 'bad', 'good', 'last year']],
      ['?days=', ['none', 'page', 'bad', 'good', 'last year', 'long ago']],
      ['?days=&website=bad', ['bad']],
      ['?days=90&website=without', ['none', 'page']],
      [`?search=${search.id}`, ['bad']],
      ['?phone=1', ['none']],
      ['?status=contacted', ['contacted']]
    ];
    for (const [query, names] of expected) expect([query, await namesOf(user, query)]).toEqual([query, names]);
  });

  it('says how many credits are left and the most a day may take', async () => {
    const { user } = await newOwner(300);
    expect(await listed(user)).toMatchObject({ left: 300, choices: [{ most: 5, credits: 100 }, { most: 10, credits: 200 }, { most: 25, credits: 500 }, { most: 50, credits: 1_000 }] });
  });

  it('goes on, on the next page, with the older ones', async () => {
    const { user, workspaceId } = await newOwner();
    for (let each = 0; each < 51; each += 1) await newListing(workspaceId, `Listing ${each}`, each / 10);
    expect(await listed(user, '?page=2')).toMatchObject({ leads: [{ name: 'Listing 50' }], total: 51, more: false });
  });

  it('asks a workspace that runs on its own keys for its key, and names no credits', async () => {
    const { user, workspaceId } = await newOwner();
    await db().update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, workspaceId));
    const { id: search } = await newMapSearch(db(), workspaceId);
    expect(await ask(actions.watch, user, { form: { search, most: '5' } })).toMatchObject({ failure: { status: 409, data: { errors: { form: expect.stringContaining('Google Maps') } } } });
    expect(await listed(user)).toMatchObject({ left: null, choices: [5, 10, 25, 50].map(most => ({ most, credits: null })) });
  });

  it('turns away an address it does not have, someone signed out and a member who does not own the workspace', async () => {
    const { user } = await newOwner();
    for (const query of ['?days=8', '?website=own', '?status=x', '?search=x', '?page=0']) expect(await ask(load, user, { path: `/app/map/new${query}` })).toMatchObject({ error: { status: 400 } });
    const handlers: PageHandler[] = [load, actions.watch, actions.unwatch, actions.mark];
    for (const handler of handlers) await expect(ask(handler, undefined, { form: {} })).rejects.toThrow('A guarded route ran without a session; the auth hook did not run');
    await db().update(memberships).set({ role: 'member' }).where(eq(memberships.userId, user.id));
    for (const handler of handlers) expect(await ask(handler, user, { form: {} })).toMatchObject({ error: { status: 403 } });
  });

  it('has an address that asks for the same again', async () => {
    const queries = fc.record({ days: fc.constantFrom(...LISTING_DAYS), website: fc.constantFrom('any' as const, 'without' as const, 'bad' as const), status: fc.constantFrom(...LEAD_STATUSES), search: fc.oneof(fc.constant(''), fc.uuid()), phone: fc.constantFrom('' as const, '1' as const), page: fc.integer({ min: 1, max: 10_000 }) });
    await fc.assert(fc.property(queries, query => {
        expect(listingQuery.parse(Object.fromEntries(new URL(listingsAddress(query), 'https://a.example').searchParams))).toEqual(query);
      }));
  });

  it('marks a business and leaves another workspace’s alone', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    const [own, theirs] = [await newListing(workspaceId, 'Mine', 1), await newListing(other.workspaceId, 'Theirs', 1)];
    expect(await ask(actions.mark, user, { form: { business: own.id, status: 'contacted' } })).toMatchObject({ data: { marked: 'contacted' } });
    expect(await ask(actions.mark, user, { form: { business: theirs.id, status: 'hidden' } })).toMatchObject({ failure: { status: 404 } });
    expect(single(await db().select().from(workspaceBusinesses).where(eq(workspaceBusinesses.businessId, theirs.id)))).toMatchObject({ status: 'new' });
  });
});

describe('watching a search', () => {
  it('begins, changes and stops a watch, for its own workspace alone', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(100), await newOwner(100)];
    const { id: search } = await newMapSearch(db(), workspaceId);
    const { id: instagram } = await newMapSearch(db(), workspaceId, { source: 'instagram', words: [], country: 'us' });
    expect(await ask(actions.watch, other.user, { form: { search, most: '5' } })).toMatchObject({ failure: { status: 404 } });
    expect(await ask(actions.watch, user, { form: { search: instagram, most: '5' } })).toMatchObject({ failure: { status: 404 } });
    expect(await ask(actions.watch, user, { form: { search, most: '5' } })).toMatchObject({ data: { watching: 'plumbers in Austin, TX' } });
    expect((await listed(user)).watches).toMatchObject([{ id: search, watch: { most: 5, looking: true, outcome: null } }]);
    await ask(actions.watch, user, { form: { search, most: '25' } });
    expect(await watchOf(search)).toMatchObject({ most: 25 });
    expect(await ask(actions.unwatch, other.user, { form: { search } })).toMatchObject({ failure: { status: 404 } });
    expect(await ask(actions.unwatch, user, { form: { search } })).toMatchObject({ data: { unwatched: true } });
    expect(await ask(actions.unwatch, user, { form: { search } })).toMatchObject({ failure: { status: 404 } });
    expect(await watchOf(search)).toBeUndefined();
    expect(await listed(user)).toMatchObject({ left: 100 });
  });

  it('alerts as its boxes say, and tells when nothing takes the notifications and when an email failed', async () => {
    const { user, workspaceId } = await newOwner(100);
    const { id: search } = await newMapSearch(db(), workspaceId);
    const alerts = async () => {
      const { reachable, watches: [first] } = (await listed(user));
      return [first!.watch!.notify, first!.watch!.email, first!.emailFailedAt, reachable];
    };
    await ask(actions.watch, user, { form: { search, most: '5', notify: 'on' } });
    expect(await alerts()).toEqual([true, false, null, false]);
    await db().insert(telegramChats).values({ userId: user.id, chatId: 77, createdAt: new Date() });
    const failedAt = new Date();
    await db().insert(notifications).values({ workspaceId, watchId: search, channel: 'email', createdAt: failedAt, failedAt });
    await ask(actions.watch, user, { form: { search, most: '5', email: 'on' } });
    expect(await alerts()).toEqual([false, true, failedAt, true]);
  });

  it('tells what is wrong with what was sent, and who has too few credits', async () => {
    const { user, workspaceId } = await newOwner(4);
    const { id: search } = await newMapSearch(db(), workspaceId);
    expect(await ask(actions.watch, user, { form: { search, most: '6' } })).toMatchObject({ failure: { status: 400, data: { errors: { most: 'Pick how many businesses a day to get.' } } } });
    expect(await ask(actions.watch, user, { form: { search: 'x', most: '5' } })).toMatchObject({ failure: { status: 400 } });
    expect(await ask(actions.unwatch, user, { form: { search: 'x' } })).toMatchObject({ failure: { status: 400 } });
    expect(await ask(actions.watch, user, { form: { search, most: '5' } })).toMatchObject({ failure: { status: 409, data: { errors: { form: expect.stringContaining('too few credits') } } } });
  });

  it('is limited, as every search is', async () => {
    const { user, workspaceId } = await newOwner(100);
    const { id: search } = await newMapSearch(db(), workspaceId);
    for (let count = 0; count < LIMITS.mapSearches.max; count += 1) await ask(actions.watch, user, { form: { search, most: '5' } });
    expect(await ask(actions.watch, user, { form: { search, most: '10' } })).toMatchObject({ failure: { status: 429 } });
    expect(await watchOf(search)).toMatchObject({ most: 5 });
  });
});
