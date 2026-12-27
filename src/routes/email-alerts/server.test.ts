import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EmailSchedule } from '#lib/server/alerts/schedule.js';
import { emailFields } from '#lib/server/alerts/settings.js';
import { single } from '#lib/server/db/rows.js';
import { clients, mapWatches, searches } from '#lib/server/db/schema.js';
import { newMapSearch, newWatch } from '#lib/server/testing/businesses.js';
import { newWorkspace } from '#lib/server/testing/finds.js';
import { outcomeOf, startWebApp, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

const NO_SUCH_LINK = 'This link does not work. Open the newest email, or sign in and change your emails under Searches, Clients or New listings.';
// Due after every search the alert tests dispatch.
const FAR = new Date('2460-01-01T00:00:00.000Z');
const HOURLY: EmailSchedule = { frequency: '1h' };

const newSearch = async (workspaceId: string, schedule: EmailSchedule | null = HOURLY) =>
  (await app.connection.db.insert(searches).values({ workspaceId, name: 'Pools', phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', ...emailFields(schedule, FAR) }).returning())[0]!;
const emailsOf = (workspaceId: string) => app.connection.db.select({ frequency: searches.emailFrequency, pausedAt: searches.emailPausedAt }).from(searches).where(eq(searches.workspaceId, workspaceId)).orderBy(asc(searches.createdAt), asc(searches.id));
/** Opens the page, signed out, as a link in an email does. */
const open = async (query: Record<string, string>) => {
  const event = await webEvent(app.connection, `/email-alerts?${new URLSearchParams(query).toString()}`);
  return outcomeOf(() => (load as (event: never) => unknown)(event as never));
};
const click = async (action: 'pause' | 'stop', form: Record<string, string>) => {
  const event = await webEvent(app.connection, `/email-alerts?/${action}`, { method: 'POST', form });
  return outcomeOf(() => (actions[action] as (event: never) => unknown)(event as never));
};

describe('the links in emails of new finds', () => {
  it('show whose emails they change without signing in, and change nothing when opened', async () => {
    const { id } = await newWorkspace(app.connection.db);
    const token = (await newSearch(id)).emailKey!;
    const shown = { token, sender: { name: 'Pools', kind: 'search', on: true, paused: false, anyOn: true }, noSuchLink: NO_SUCH_LINK };
    expect(await open({ token, do: 'pause' })).toEqual({ data: { ...shown, stop: false } });
    expect(await open({ token, do: 'stop' })).toEqual({ data: { ...shown, stop: true } });
    expect(await emailsOf(id)).toEqual([{ frequency: '1h', pausedAt: null }]);
  });

  it('pause the emails of their search alone, once their button is pressed', async () => {
    const { id } = await newWorkspace(app.connection.db);
    const token = (await newSearch(id)).emailKey!;
    await newSearch(id);
    expect(await click('pause', { token })).toEqual({ data: { paused: true } });
    const [first, second] = await emailsOf(id);
    expect([first!.pausedAt, second!.pausedAt].filter(at => at === null)).toHaveLength(1);
    expect(await open({ token, do: 'pause' })).toMatchObject({ data: { sender: { on: true, paused: true } } });
  });

  it('stop the emails of a watched map search alone, and with every other', async () => {
    const { db } = app.connection;
    const { id } = await newWorkspace(db);
    const watch = async () => newWatch(db, await newMapSearch(db, id), { emailSince: FAR, notifySince: FAR });
    const [mine, other] = [await watch(), await watch()];
    const token = mine.emailKey!;
    const on = async () => new Map((await db.select().from(mapWatches).where(eq(mapWatches.workspaceId, id))).map(({ searchId, emailSince, notifySince }) => [searchId, [emailSince, notifySince]]));
    expect(await open({ token, do: 'pause' })).toMatchObject({ data: { sender: { name: 'plumbers in Austin, TX', kind: 'watch', on: true, paused: false, anyOn: true } } });
    expect(await click('pause', { token })).toEqual({ data: { paused: true } });
    expect(await click('pause', { token })).toEqual({ data: { paused: false } });
    expect(await on()).toEqual(new Map([[mine.searchId, [null, FAR]], [other.searchId, [FAR, FAR]]]));
    expect(await click('stop', { token })).toEqual({ data: { stopped: true } });
    expect(await on()).toEqual(new Map([[mine.searchId, [null, FAR]], [other.searchId, [null, FAR]]]));
    expect(await open({ token, do: 'pause' })).toMatchObject({ data: { sender: { on: false, anyOn: false } } });
  });

  it('turn off every email of their workspace and of no other', async () => {
    const [mine, other] = [await newWorkspace(app.connection.db), await newWorkspace(app.connection.db)];
    const token = (await newSearch(mine.id)).emailKey!;
    await newSearch(mine.id);
    await newSearch(other.id);
    expect(await click('stop', { token })).toEqual({ data: { stopped: true } });
    expect(await emailsOf(mine.id)).toEqual([{ frequency: null, pausedAt: null }, { frequency: null, pausedAt: null }]);
    expect(await emailsOf(other.id)).toEqual([{ frequency: '1h', pausedAt: null }]);
    expect(await open({ token, do: 'stop' })).toMatchObject({ data: { sender: { on: false, anyOn: false } } });
  });

  it('still turn off the emails of the other searches once their own search emails nothing', async () => {
    const { id } = await newWorkspace(app.connection.db);
    const token = (await newSearch(id, null)).emailKey!;
    await newSearch(id);
    expect(await open({ token, do: 'stop' })).toMatchObject({ data: { sender: { on: false, anyOn: true } } });
    expect(await click('stop', { token })).toEqual({ data: { stopped: true } });
    expect(await open({ token, do: 'stop' })).toMatchObject({ data: { sender: { on: false, anyOn: false } } });
    expect(await emailsOf(id)).toEqual([{ frequency: null, pausedAt: null }, { frequency: null, pausedAt: null }]);
  });

  it('say that nothing was paused when their search emails nothing any more', async () => {
    const { id } = await newWorkspace(app.connection.db);
    const token = (await newSearch(id, null)).emailKey!;
    expect(await click('pause', { token })).toEqual({ data: { paused: false } });
    expect(await emailsOf(id)).toEqual([{ frequency: null, pausedAt: null }]);
  });

  it('stop the emails of their client alone, which only its own page turns on again, or with those of every search', async () => {
    const [{ id }, { id: elsewhere }] = [await newWorkspace(app.connection.db), await newWorkspace(app.connection.db)];
    const newClient = async (name: string, workspaceId: string) => single(await app.connection.db.insert(clients).values({ workspaceId, name, tasksPerDay: 1, hour: 9, timeZone: 'UTC', notify: true, email: true, nextAt: FAR }).returning());
    const [client, other, theirs] = [await newClient('Acme', id), await newClient('Best', id), await newClient('Else', elsewhere)];
    await newSearch(id);
    const token = client.emailKey;
    const on = async () => (await app.connection.db.select({ email: clients.email, notify: clients.notify }).from(clients).where(eq(clients.workspaceId, id)).orderBy(asc(clients.name))).map(({ email, notify }) => [email, notify]);
    expect(await open({ token, do: 'pause' })).toMatchObject({ data: { sender: { name: 'Acme', kind: 'client', on: true, paused: false, anyOn: true } } });
    expect(await click('pause', { token })).toEqual({ data: { paused: true } });
    expect(await click('pause', { token })).toEqual({ data: { paused: false } });
    expect(await on()).toEqual([[false, true], [true, true]]);
    expect(await emailsOf(id)).toEqual([{ frequency: '1h', pausedAt: null }]);
    expect(await click('stop', { token: other.emailKey })).toEqual({ data: { stopped: true } });
    expect(await on()).toEqual([[false, true], [false, true]]);
    expect(await app.connection.db.select().from(clients).where(eq(clients.workspaceId, elsewhere))).toEqual([theirs]);
    expect(await emailsOf(id)).toEqual([{ frequency: null, pausedAt: null }]);
    expect(await open({ token, do: 'stop' })).toMatchObject({ data: { sender: { on: false, anyOn: false } } });
    await app.connection.db.update(clients).set({ email: true }).where(eq(clients.id, other.id));
    expect(await open({ token, do: 'stop' })).toMatchObject({ data: { sender: { on: false, anyOn: true } } });
  });

  it('do nothing with a key no search has or that is not one', async () => {
    for (const token of [randomUUID(), 'x', '']) expect(await open({ token })).toEqual({ data: { token, stop: false, sender: null, noSuchLink: NO_SUCH_LINK } });
    for (const action of ['pause', 'stop'] as const) {
      expect(await click(action, { token: randomUUID() })).toEqual({ failure: { status: 404, data: { errors: { form: NO_SUCH_LINK }, values: {} } } });
      expect(await click(action, { token: 'x' })).toEqual({ failure: { status: 400, data: { errors: { token: NO_SUCH_LINK }, values: { token: 'x' } } } });
      expect(await click(action, {})).toMatchObject({ failure: { status: 400 } });
    }
  });
});
