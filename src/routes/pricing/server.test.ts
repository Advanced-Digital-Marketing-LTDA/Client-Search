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

const open = async (token?: string) => outcomeOf(async () => load((await webEvent(app.connection, '/pricing', { token })) as never));

it('shows anyone the lifetime places left as they are, and what a month of each schedule takes', async () => {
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
  expect(await outcomeOf(async () => loadHome((await webEvent(app.connection, '/')) as never))).toEqual({ data: { sells: true } });
  expect(await open()).toMatchObject({ data: { signedIn: false, frequencies: expect.arrayContaining([{ id: '15m', label: 'Every 15 minutes', runs: 2_880 }, { id: '1h', label: 'Every hour', runs: 720 }, { id: '7d', label: 'Every week', runs: 4 }]) } });
  expect(await open(await tokenFor(app.connection, { id: (await newOwner(db)).userId }))).toMatchObject({ data: { signedIn: true } });
});
