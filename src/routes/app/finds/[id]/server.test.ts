import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser } from '#lib/server/auth/users.js';
import { single } from '#lib/server/db/rows.js';
import { communities, memberships } from '#lib/server/db/schema.js';
import { communityOf } from '#lib/search/communities.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { anyScore, stealthWith } from '#lib/server/testing/communities.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp({ ANTHROPIC_API_KEY: 'claude-app' });
});
afterAll(() => app.close());

const db = () => app.connection.db;
const LINE = 50;
const communityName = async (workspaceId: string) => communityOf(single(await db().select({ key: communities.key }).from(communities).where(eq(communities.workspaceId, workspaceId))).key).name;

describe('a find’s form actions in stealth mode', () => {
  it('refuse a reply idea and marking done only for a find that scores 50 or more', async () => {
    await fc.assert(
      fc.asyncProperty(anyScore, fc.integer({ min: 1, max: 50 }), async (score, ratio) => {
        const user = await createUser(db(), captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
        const { workspaceId } = single(await db().select({ workspaceId: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)));
        const find = single((await stealthWith(db(), workspaceId, [score], ratio)).finds);
        const post = async (handler: unknown, form: Record<string, string>) => {
          const event = await webEvent(app.connection, `/app/finds/${find.id}`, { method: 'POST', token: await tokenFor(app.connection, user), form });
          Object.assign(event, { params: { id: find.id } });
          return outcomeOf(() => (handler as (event: never) => unknown)(event as never));
        };
        const refused = (message: string) => ({ failure: { status: 409, data: { errors: { form: message }, values: {} } } });
        const locked = refused(`This find is locked until you have done ${ratio} ordinary interactions in ${await communityName(workspaceId)}. You have done 0.`);
        const done = () => post(actions.done, { type: 'comment', client: '', link: '' });
        // An open one gets past the lock to the credits a reply idea takes, which a new workspace has none of.
        expect(await post(actions.reply, {})).toEqual(score >= LINE ? locked : refused('You have no credits left. A reply idea takes 1.'));
        expect(await done()).toEqual(score >= LINE ? locked : { data: { did: 'done' } });
      }),
      { numRuns: 25 }
    );
  });
});
