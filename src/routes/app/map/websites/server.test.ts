import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LEAD_STATUSES, pictureAddress, websitesAddress } from '#lib/map.js';
import type { User } from '#lib/server/auth/users.js';
import { single } from '#lib/server/db/rows.js';
import { businesses, memberships, providerKeys, websiteChecks, websites, workspaceBusinesses, workspaces } from '#lib/server/db/schema.js';
import { LIMITS } from '#lib/server/limits.js';
import { websiteQuery } from '#lib/server/map/website-leads.js';
import { JPEG } from '#lib/server/testing/browser.js';
import { newLead, newMapSearch } from '#lib/server/testing/businesses.js';
import { askPage, newPageOwner, type PageAsk, type PageHandler } from '#lib/server/testing/pages.js';
import { startWebApp, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';
import { GET } from './[website]/[view]/+server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp({ ANTHROPIC_API_KEY: 'sk-ant-app' });
});
afterAll(() => app.close());

const db = () => app.connection.db;
const NOW = new Date();
const newOwner = (credits?: number) => newPageOwner(db(), credits);
const ask = (handler: PageHandler, user: User | undefined, options: Partial<Omit<PageAsk, 'user'>> = {}) => askPage(app.connection, handler, { user, path: '/app/map/websites', ...options });
type Listed = { data: { leads: { name: string; check: { id: string } }[]; checks: { left: number; latest: unknown }; left: number | null } };
const listed = async (user: User, query = '') => ((await ask(load, user, { path: `/app/map/websites${query}` })) as Listed).data;
const namesOf = async (user: User, query = '') => (await listed(user, query)).leads.map(({ name }) => name);
const picture = (text: string) => Buffer.concat([JPEG, Buffer.from(text)]);

/** A business whose website was checked, with what that found. */
async function newChecked(workspaceId: string, name: string, found: Partial<typeof websites.$inferInsert> = {}, { lead, ...fields }: Parameters<typeof newLead>[2] & { lead?: Parameters<typeof newLead>[3] } = {}) {
  const homepage = `https://${randomUUID()}.example.com/`;
  const pictured = found.score !== undefined || found.state === 'lost' || found.state === 'blocked';
  const state = found.state ?? 'scored';
  const { id: website } = single(await db().insert(websites).values({ homepage, state, reasons: [], checkedAt: NOW, ...(pictured && { desktop: picture(`${name} wide`), phone: picture(`${name} narrow`) }), ...found }).returning({ id: websites.id }));
  const { id } = await newLead(db(), workspaceId, { name, website: `${homepage}?ref=maps`, websiteKind: 'own', ...fields }, lead);
  return { id, website, homepage };
}

describe('the list of bad websites', () => {
  it('shows what the check found of each, the worst first, and leaves out the good ones', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    expect(await listed(user)).toMatchObject({ leads: [], total: 0, checks: { left: 0, latest: null }, searches: [] });
    const search = await newMapSearch(db(), workspaceId);
    const { id, website, homepage } = await newChecked(workspaceId, 'Poor', { score: 90, reasons: ['Hard to read'] }, { sourceId: 'place-1', reviews: 3, lead: { searchId: search.id } });
    await newChecked(workspaceId, 'Few reviews', { score: 60 }, { reviews: 1 });
    await newChecked(workspaceId, 'Many reviews', { score: 60 }, { reviews: 8 });
    await newChecked(workspaceId, 'Good', { score: 49 });
    await newChecked(workspaceId, 'Down', { state: 'down' }, { source: 'typed' });
    await newLead(db(), workspaceId, { name: 'Unchecked', website: 'https://unchecked.example.com/', websiteKind: 'own' });
    await newChecked(other.workspaceId, 'Another’s', { score: 100 });
    const { leads, ...rest } = await listed(user);
    expect(leads.map(({ name }) => name)).toEqual(['Down', 'Poor', 'Many reviews', 'Few reviews']);
    expect(leads[1]).toMatchObject({ id, website: `${homepage}?ref=maps`, search: 'plumbers in Austin, TX', check: { id: website, state: 'scored', score: 90, reasons: ['Hard to read'], checkedAt: NOW }, mapUrl: expect.stringContaining('query_place_id=place-1') });
    expect(leads[0]).toMatchObject({ mapUrl: null });
    expect(rest).toMatchObject({ total: 4, more: false, checks: { left: 1 }, searches: [{ id: search.id }] });
  });

  it('narrows to what was found, a lowest score, a search, a status and a phone', async () => {
    const { user, workspaceId } = await newOwner();
    const search = await newMapSearch(db(), workspaceId);
    await newChecked(workspaceId, 'poor', { score: 80 }, { phone: '1', reviews: 9, lead: { searchId: search.id } });
    await newChecked(workspaceId, 'fair', { score: 50 });
    await newChecked(workspaceId, 'good', { score: 10 });
    for (const [at, state] of (['lost', 'elsewhere', 'down', 'blocked', 'unreached'] as const).entries()) await newChecked(workspaceId, state, { state }, { reviews: 5 - at });
    await newChecked(workspaceId, 'contacted', { score: 70 }, { lead: { status: 'contacted' } });
    await newChecked(workspaceId, 'hidden', { score: 70 }, { lead: { status: 'hidden' } });
    const gone = ['lost', 'elsewhere', 'down'];
    const expected: [string, string[]][] = [
      ['', [...gone, 'poor', 'fair']],
      ['?score=51', [...gone, 'poor']],
      ['?score=0', [...gone, 'poor', 'fair', 'good']],
      ['?found=gone', gone],
      ['?found=unsure', ['blocked', 'unreached']],
      ['?found=all', [...gone, 'blocked', 'unreached', 'poor', 'fair', 'good']],
      ['?phone=1', ['poor']],
      [`?search=${search.id}`, ['poor']],
      ['?status=contacted', ['contacted']],
      ['?status=hidden', ['hidden']]
    ];
    for (const [query, names] of expected) expect(await namesOf(user, query), query).toEqual(names);
  });

  it('refuses an address it does not know, someone signed out and a member who does not own the workspace', async () => {
    const { user, workspaceId } = await newOwner();
    for (const query of ['?found=x', '?score=101', '?score=-1', '?phone=2']) expect(await ask(load, user, { path: `/app/map/websites${query}` }), query).toMatchObject({ error: { status: 400 } });
    const handlers = [load, actions.mark, actions.check, actions.add, GET];
    for (const handler of handlers) await expect(ask(handler, undefined, { form: {} })).rejects.toThrow('A guarded route ran without a session; the auth hook did not run');
    await db().update(memberships).set({ role: 'member' }).where(eq(memberships.workspaceId, workspaceId));
    for (const handler of handlers) expect(await ask(handler, user, { form: {} })).toEqual({ error: { status: 403, message: 'Only the workspace’s owner can see and change its map searches.' } });
  });

  it('has an address for each way to narrow it, which reads back the same', async () => {
    const query = fc.record({ found: fc.constantFrom('bad', 'gone', 'unsure', 'all'), status: fc.constantFrom(...LEAD_STATUSES), search: fc.oneof(fc.constant(''), fc.uuid()), score: fc.nat(100), phone: fc.constantFrom('', '1'), page: fc.integer({ min: 1, max: 99 }) });
    await fc.assert(fc.property(query, asked => {
      expect(websiteQuery.parse(Object.fromEntries(new URL(websitesAddress(asked as never), 'https://app.example').searchParams))).toEqual(asked);
    }));
    expect(websitesAddress(websiteQuery.parse({}))).toBe('/app/map/websites');
  });

  it('marks a business', async () => {
    const { user, workspaceId } = await newOwner();
    const { id } = await newChecked(workspaceId, 'Poor', { score: 90 });
    expect(await ask(actions.mark, user, { form: { business: id, status: 'contacted' } })).toEqual({ data: { marked: 'contacted' } });
    expect([await namesOf(user), await namesOf(user, '?status=contacted')]).toEqual([[], ['Poor']]);
  });
});

describe('the pictures of a website', () => {
  const see = (user: User, website: string, view: string) => ask(GET, user, { path: `/app/map/websites/${website}/${view}`, params: { website, view } });
  it('are shown only to a workspace with a business it is the website of', async () => {
    const [{ user, workspaceId }, other] = [await newOwner(), await newOwner()];
    const { id, website } = await newChecked(workspaceId, 'Poor', { score: 90 });
    for (const [view, text] of [['desktop', 'Poor wide'], ['phone', 'Poor narrow']] as const) {
      expect(pictureAddress(website, view)).toBe(`/app/map/websites/${website}/${view}`);
      const { data: answer } = (await see(user, website, view)) as { data: Response };
      expect(Buffer.from(await answer.arrayBuffer())).toEqual(picture(text));
      expect(Object.fromEntries(answer.headers)).toEqual({ 'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-cache' });
    }
    const missing = { error: { status: 404 } };
    expect(await see(other.user, website, 'desktop')).toMatchObject(missing);
    await db().insert(workspaceBusinesses).values({ workspaceId: other.workspaceId, businessId: id });
    expect(await see(other.user, website, 'desktop')).toMatchObject({ data: { status: 200 } });
    const down = await newChecked(workspaceId, 'Down', { state: 'down' });
    for (const [asked, view] of [[down.website, 'desktop'], [randomUUID(), 'desktop'], ['x', 'desktop'], [website, 'homepage']] as const) expect(await see(user, asked, view), `${asked} ${view}`).toMatchObject(missing);
  });
});

describe('checking websites', () => {
  const check = (user: User, form: Record<string, string> = {}) => ask(actions.check, user, { form: { most: '25', search: '', ...form } });
  const add = (user: User, addresses: string) => ask(actions.add, user, { form: { addresses } });
  const refusal = (status: number, errors: Record<string, string>) => ({ failure: { status, data: { errors } } });
  const uncheckedOne = (workspaceId: string) => newLead(db(), workspaceId, { website: `https://${randomUUID()}.example.com/`, websiteKind: 'own' });

  it('begins with those on the list, and shows how it goes', async () => {
    const { user, workspaceId } = await newOwner(26);
    expect(await check(user)).toMatchObject(refusal(409, { form: 'There is no website left to check.' }));
    await uncheckedOne(workspaceId);
    expect(await listed(user)).toMatchObject({ left: 26, checks: { left: 1, latest: null }, choices: [25, 50, 100, 200].map(most => ({ most, credits: most })) });
    expect(await check(user)).toEqual({ data: { checking: 1 } });
    expect(await listed(user)).toMatchObject({ left: 25, checks: { latest: { total: 1, checked: 0, taken: 0, outcome: null } } });
    expect(await check(user)).toMatchObject(refusal(409, { form: 'A check is still running. Begin the next one when it is done.' }));
  });

  it('adds the addresses typed in, and says what is wrong with one', async () => {
    const { user, workspaceId } = await newOwner(1);
    const host = `${randomUUID()}.example.com`;
    expect(await add(user, 'nonsense')).toMatchObject({ failure: { status: 400, data: { errors: { addresses: '“nonsense” is not a web address.' }, values: { addresses: 'nonsense' } } } });
    expect(await add(user, 'x'.repeat(30_000))).toMatchObject({ failure: { status: 400 } });
    expect(await add(user, `${host}\nother.${host}`)).toMatchObject({ failure: { status: 409, data: { errors: { form: 'This takes up to 2 credits, more than you have left.' }, values: { addresses: `https://${host}/\nhttps://other.${host}/` } } } });
    expect(await add(user, host)).toEqual({ data: { checking: 1 } });
    expect(await db().select({ name: businesses.name }).from(workspaceBusinesses).innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId)).where(eq(workspaceBusinesses.workspaceId, workspaceId))).toEqual([{ name: host }]);
    await db().update(websiteChecks).set({ outcome: 'done', holdId: null }).where(eq(websiteChecks.workspaceId, workspaceId));
    expect(await add(user, `new.${host}`)).toMatchObject(refusal(409, { form: 'This takes up to 1 credit, more than you have left.' }));
  });

  it('needs a number and a search from the lists', async () => {
    const { user } = await newOwner();
    expect(await check(user, { most: '26', search: 'x' })).toMatchObject(refusal(400, { most: 'Pick how many websites to check.', search: 'Pick a search from the list.' }));
  });

  it('needs a Claude key of its own on the lifetime plan, and shows no credits there', async () => {
    const { user, workspaceId } = await newOwner();
    await db().update(workspaces).set({ lifetimeAt: NOW }).where(eq(workspaces.id, workspaceId));
    await uncheckedOne(workspaceId);
    expect(await listed(user)).toMatchObject({ left: null, choices: [25, 50, 100, 200].map(most => ({ most, credits: null })) });
    expect(await check(user)).toMatchObject(refusal(409, { form: 'Save your Anthropic (Claude) key in Provider keys first.' }));
    await db().insert(providerKeys).values({ workspaceId, provider: 'anthropic', sealed: Buffer.from('sealed with another key'), savedAt: NOW });
    expect(await check(user)).toMatchObject(refusal(409, { form: 'Your Anthropic (Claude) key does not work. Save it again in Provider keys.' }));
  });

  it('begins a limited number of times an hour', async () => {
    const { user } = await newOwner();
    for (let turn = 0; turn < LIMITS.mapSearches.max; turn += 1) expect(await check(user)).toMatchObject({ failure: { status: 409 } });
    expect(await check(user)).toMatchObject({ failure: { status: 429 } });
    expect(await add(user, 'joes.example.com')).toMatchObject({ failure: { status: 429, data: { values: { addresses: 'https://joes.example.com/' } } } });
  });
});
