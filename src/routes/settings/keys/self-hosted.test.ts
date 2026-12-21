import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createUser } from '#lib/server/auth/users.js';
import { memberships } from '#lib/server/db/schema.js';
import { resolveProviderKey } from '#lib/server/providers/keys.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, TEST_PROVIDER_KEY_ENCRYPTION_KEY, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

// Its own file, since the app is configured once per process: here as a self-hosted server, with no app keys.
let app: WebApp;
beforeAll(async () => {
  app = await startWebApp({ DEPLOYMENT_MODE: 'self-hosted', PERPLEXITY_API_KEY: undefined });
});
afterAll(() => app.close());

type Run = (event: never) => unknown;
const run = (action: Run, event: unknown) => outcomeOf(() => action(event as never));

it('runs every provider on the keys saved here, Telegram too, whatever the plan', async () => {
  const user = await createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  const token = await tokenFor(app.connection, user);
  const workspaceId = (await app.connection.db.select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)))[0]!.id;
  for (const [provider, form] of [
    ['perplexity', { apiKey: 'pplx-own' }],
    ['telegram', { botToken: '123:own' }]
  ] as const) {
    expect(await run(actions.save as Run, await webEvent(app.connection, '/settings/keys?/save', { method: 'POST', token, form: { provider, ...form } }))).toEqual({ data: { saved: provider } });
    expect(await resolveProviderKey(app.connection.db, captureLogs().logger, { mode: 'self-hosted', appKeys: {}, sealKey: TEST_PROVIDER_KEY_ENCRYPTION_KEY }, workspaceId, provider)).toEqual({ source: 'workspace', credentials: form });
  }
  const page = (await run(load as Run, await webEvent(app.connection, '/settings/keys', { token }))) as { data: { plan: string; providers: { id: string; source: string; on: boolean }[] } };
  expect(page.data.plan).toBe('self-hosted');
  expect(page.data.providers.every(row => row.source === 'workspace')).toBe(true);
  expect(page.data.providers.filter(row => row.on).map(row => row.id)).toEqual(['perplexity', 'telegram']);
});
