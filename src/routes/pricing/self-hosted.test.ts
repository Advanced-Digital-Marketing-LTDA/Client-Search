import { expect, it } from 'vitest';
import { outcomeOf, startWebApp, webEvent } from '#lib/server/testing/web.js';
import { load as loadHome } from '../+page.server.js';
import { load } from './+page.server.js';

it('is not there on a self-hosted server, whose home page does not lead to it', async () => {
  const app = await startWebApp({ DEPLOYMENT_MODE: 'self-hosted', PERPLEXITY_API_KEY: undefined });
  try {
    expect(await outcomeOf(async () => load((await webEvent(app.connection, '/pricing')) as never))).toEqual({ error: { status: 404, message: 'Not Found' } });
    expect(await outcomeOf(async () => loadHome((await webEvent(app.connection, '/')) as never))).toEqual({ data: { sells: false, signedIn: false } });
  } finally {
    await app.close();
  }
});
