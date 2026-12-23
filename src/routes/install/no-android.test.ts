import { expect, it } from 'vitest';
import { outcomeOf, startWebApp, webEvent } from '#lib/server/testing/web.js';
import { GET } from '../[x+2e]well-known/assetlinks.json/+server.js';
import { load } from './+page.server.js';

it('offers no Android app, and vouches for none, on a server that has none', async () => {
  const app = await startWebApp();
  try {
    expect(await outcomeOf(async () => load((await webEvent(app.connection, '/install')) as never))).toEqual({ data: { download: null } });
    expect(await outcomeOf(async () => GET((await webEvent(app.connection, '/.well-known/assetlinks.json')) as never))).toEqual({ error: { status: 404, message: 'Not Found' } });
  } finally {
    await app.close();
  }
});
