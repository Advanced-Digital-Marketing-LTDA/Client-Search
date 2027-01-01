import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { freePlace, holdPlace } from '#lib/server/billing/lifetime.js';
import { lifetimePlaces } from '#lib/server/db/schema.js';
import { newOwner } from '#lib/server/testing/alerts.js';
import { newWorkspace } from '#lib/server/testing/finds.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { load as loadHome } from '../+page.server.js';
import { load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

const open = (token?: string) => outcomeOf(async () => load((await webEvent(app.connection, '/pricing', { token })) as never));

it('shows anyone the lifetime places left as they are and how often each schedule runs in a month', async () => {
  const { db } = app.connection;
  const { logger } = captureLogs();
  const { id } = await newWorkspace(db);
  await db.transaction(tx => holdPlace(tx, logger, id));
  await db.transaction(async tx => {
    // Keeps the count still, since other tests sell places meanwhile.
    await tx.execute(sql`lock table ${lifetimePlaces} in share row exclusive mode`);
    const taken = await tx.$count(lifetimePlaces);
    expect(taken).toBeGreaterThan(0);
    expect(await open()).toMatchObject({ data: { places: 1_000 - taken } });
  });
  await freePlace(db, logger, id);
  const [home, logs] = [await webEvent(app.connection, '/'), captureLogs()];
  home.locals.log = logs.logger;
  expect(await outcomeOf(async () => await loadHome(home as never))).toEqual({ data: { sells: true, signedIn: false } });
  expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, sells: true, msg: 'Home page shown' }));
  expect(await open()).toMatchObject({ data: { signedIn: false, frequencies: expect.arrayContaining([{ id: '15m', label: 'Every 15 minutes', runs: 2_880 }, { id: '1h', label: 'Every hour', runs: 720 }, { id: '7d', label: 'Every week', runs: 4 }]) } });
  expect(await open(await tokenFor(app.connection, { id: (await newOwner(db)).userId }))).toMatchObject({ data: { signedIn: true } });
});

it('has the home page tell a visitor, who can sign up, from a user who is signed in', async () => {
  const openHome = (token?: string) => outcomeOf(async () => loadHome((await webEvent(app.connection, '/', { token })) as never));
  const user = { id: (await newOwner(app.connection.db)).userId };
  expect(await openHome()).toMatchObject({ data: { signedIn: false } });
  expect(await openHome('not a session')).toMatchObject({ data: { signedIn: false } });
  expect(await openHome(await tokenFor(app.connection, user, 'second_factor'))).toMatchObject({ data: { signedIn: false } });
  expect(await openHome(await tokenFor(app.connection, user))).toMatchObject({ data: { signedIn: true } });
});

it('names the credits each engine takes, and what each of its searches covers, as a run is charged them', async () => {
  const { engines, replyCredits, map, instagram, websiteCredits } = ((await open()) as { data: { engines: { id: string; bySite: unknown; perCall: number; perOpenCall: number; perPost: number; callFor: string | null }[]; replyCredits: number; map: unknown; instagram: unknown; websiteCredits: number } }).data;
  expect(Object.fromEntries(engines.map(({ id, perCall, perOpenCall, perPost, callFor }) => [id, [perCall, perOpenCall, perPost, callFor]]))).toEqual({
    perplexity: [1, 1, 0, 'platform'],
    brightdata: [2, 2, 0, 'site'],
    dataforseo: [12, 4, 0, 'site'],
    parallel: [11, 11, 0, 'platform'],
    brave: [5, 5, 0, 'site'],
    tavily: [8, 8, 0, 'platform'],
    youcom: [5, 5, 0, 'platform'],
    gemini: [14, 14, 0, 'all'],
    exa: [14, 14, 0, 'platform'],
    apify: [16, 0, 0, 'site'],
    xai: [0, 0, 5, null]
  });
  expect(engines.flatMap(({ id, bySite }) => (bySite ? [[id, bySite]] : []))).toEqual([['apify', [{ name: 'Indeed', credits: 3 }, { name: 'Reddit', credits: 11 }, { name: 'Instagram', credits: 16 }]]]);
  expect(engines.map(({ id }) => id).slice(-2)).toEqual(['apify', 'xai']);
  expect(replyCredits).toBe(1);
  expect(map).toEqual({ place: 5, page: 35, businesses: 20 });
  expect(instagram).toEqual({ page: 1, results: 10 });
  expect(websiteCredits).toBe(1);
});
