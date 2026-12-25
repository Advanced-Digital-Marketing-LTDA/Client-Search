import { afterAll, beforeAll, expect, it } from 'vitest';
import { newOwner } from '#lib/server/testing/alerts.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

const open = (token?: string) => outcomeOf(async () => load((await webEvent(app.connection, '/', { token })) as never));

it('tells a visitor, who can sign up, from a user who is signed in', async () => {
  const user = { id: (await newOwner(app.connection.db)).userId };
  expect(await open()).toMatchObject({ data: { signedIn: false } });
  expect(await open('not a session')).toMatchObject({ data: { signedIn: false } });
  expect(await open(await tokenFor(app.connection, user, 'second_factor'))).toMatchObject({ data: { signedIn: false } });
  expect(await open(await tokenFor(app.connection, user))).toMatchObject({ data: { signedIn: true } });
});
