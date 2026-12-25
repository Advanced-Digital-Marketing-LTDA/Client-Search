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

it('names the credits each engine takes, as a run is charged them', async () => {
  const { engines, replyCredits } = ((await open()) as { data: { engines: { id: string; perCall: number; perPost: number; eachSite: boolean }[]; replyCredits: number } }).data;
  expect(Object.fromEntries(engines.map(({ id, perCall, perPost, eachSite }) => [id, [perCall, perPost, eachSite]]))).toEqual({
    perplexity: [1, 0, false],
    brightdata: [1, 0, true],
    dataforseo: [1, 0, true],
    parallel: [1, 0, false],
    brave: [2, 0, true],
    tavily: [2, 0, false],
    youcom: [2, 0, false],
    gemini: [3, 0, false],
    exa: [3, 0, false],
    xai: [0, 1, false]
  });
  expect(replyCredits).toBe(1);
});
