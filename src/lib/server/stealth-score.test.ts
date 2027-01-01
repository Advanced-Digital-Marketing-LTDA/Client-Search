import { and, eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { communityOf } from '#lib/search/communities.js';
import { actions } from '../../routes/app/finds/[id]/+page.server.js';
import { markDone } from './actions.js';
import { createUser } from './auth/users.js';
import { guarded, lockOf, ordinaryNeeded, platformsOf, setRatio, setStealth } from './communities.js';
import { single } from './db/rows.js';
import { communities, findScores, memberships, workspaceFinds } from './db/schema.js';
import { uniqueEmail } from './testing/auth.js';
import { addPost, joinAt } from './testing/communities.js';
import { newWorkspace, newWorkspaceFind, randomHash } from './testing/finds.js';
import { captureLogs } from './testing/log-capture.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from './testing/web.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp({ ANTHROPIC_API_KEY: 'claude-app' });
});
afterAll(() => app.close());

const db = () => app.connection.db;
const quiet = () => captureLogs().logger;

/** Any score, with the ones around the line drawn often. */
const anyScore = fc.oneof(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 47, max: 52 }));
const LINE = 50;

/** Puts a workspace in stealth mode with finds of these scores in one new subreddit, which takes `ratio` ordinary interactions. */
async function stealthWith(workspaceId: string, scores: readonly number[], ratio: number) {
  await setStealth({ db: db(), logger: quiet(), now: new Date() }, workspaceId, true);
  const subreddit = `p${randomHash().slice(0, 12)}`;
  const communityId = await joinAt(db(), workspaceId, `https://www.reddit.com/r/${subreddit}/comments/0`);
  expect(await setRatio(db(), quiet(), { workspaceId, platform: `reddit.com/r/${subreddit}`, ratio })).toBe(true);
  const finds = [];
  for (const intent of scores) {
    const find = await newWorkspaceFind(db(), workspaceId);
    await db().update(workspaceFinds).set({ communityId }).where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, find.id)));
    await db().update(findScores).set({ intent }).where(and(eq(findScores.workspaceId, workspaceId), eq(findScores.findId, find.id)));
    finds.push(find);
  }
  return { workspaceId, communityId, finds };
}
const newStealth = async (scores: readonly number[], ratio: number) => stealthWith((await newWorkspace(db())).id, scores, ratio);

let clock = Date.parse('2026-12-01T00:00:00Z');
/** Marks a find or an ordinary post done, each later than the one before. */
const done = async (workspaceId: string, target: { findId: string } | { postId: string }) => {
  const marked = await markDone({ db: db(), logger: quiet(), now: new Date((clock += 60_000)) }, { workspaceId, ...target }, { type: 'comment', clientId: null, ownUrl: null });
  expect(marked).toBe('done');
};
const takePart = async (workspaceId: string, communityId: string, times: number) => {
  for (let i = 0; i < times; i++) await done(workspaceId, { postId: await addPost(db(), { workspaceId, communityId }, randomHash()) });
};

/** A new user whose workspace has one find of this score in stealth mode, with what the find's page form actions answer them. */
async function ownerOf(score: number, ratio: number) {
  const user = await createUser(db(), quiet(), { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  const { workspaceId } = single(await db().select({ workspaceId: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)));
  const id = single((await stealthWith(workspaceId, [score], ratio)).finds).id;
  const { key } = single(await db().select({ key: communities.key }).from(communities).where(eq(communities.workspaceId, workspaceId)));
  const post = async (handler: unknown, form: Record<string, string>) => {
    const event = await webEvent(app.connection, `/app/finds/${id}`, { method: 'POST', token: await tokenFor(app.connection, user), form });
    Object.assign(event, { params: { id } });
    return outcomeOf(() => (handler as (event: never) => unknown)(event as never));
  };
  return { community: communityOf(key).name, post };
}
const refused = (message: string) => ({ failure: { status: 409, data: { errors: { form: message }, values: {} } } });

describe('stealth mode and the score of a find', () => {
  it('locks exactly the finds that score 50 or more, until enough ordinary interactions are done', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(anyScore, { minLength: 1, maxLength: 4 }), fc.integer({ min: 1, max: 4 }), fc.nat(3), async (scores, ratio, before) => {
        const ordinary = before % ratio;
        const { workspaceId, communityId, finds } = await newStealth(scores, ratio);
        await takePart(workspaceId, communityId, ordinary);
        const shown = await guarded(db(), quiet(), workspaceId, finds);
        for (const [index, find] of finds.entries()) {
          const locked = scores[index]! >= LINE;
          expect(shown[index]!.url).toBe(locked ? null : find.url);
          expect((await lockOf(db(), quiet(), workspaceId, find.id)) !== null).toBe(locked);
        }
        const needed = scores.filter(intent => intent >= LINE).length;
        expect((await ordinaryNeeded(db(), quiet(), workspaceId, finds.map(({ id }) => id))).get(communityId) ?? 0).toBe(needed > 0 ? needed * ratio - ordinary : 0);
      }),
      { numRuns: 40 }
    );
  });

  it('counts the ordinary interactions since the last sales reply to a find that scores 50 or more', async () => {
    /** An ordinary interaction, or a sales reply to a find of some score. */
    const step = fc.oneof(fc.constant(null), anyScore);
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8 }), fc.integer({ min: 50, max: 100 }), fc.integer({ min: 1, max: 4 }), async (steps, waiting, ratio) => {
        const replied = steps.filter(intent => intent !== null);
        const { workspaceId, communityId, finds } = await newStealth([waiting, ...replied], ratio);
        const [first, ...toReply] = finds;
        for (const intent of steps) {
          if (intent === null) await takePart(workspaceId, communityId, 1);
          else await done(workspaceId, { findId: toReply.shift()!.id });
        }
        const lastToRestart = steps.findLastIndex(intent => intent !== null && intent >= LINE);
        const counted = steps.slice(lastToRestart + 1).filter(intent => intent === null).length;
        const [platform] = await platformsOf(db(), quiet(), workspaceId);
        expect(platform!.replies).toBe(replied.length);
        expect(platform!.ordinary).toBe(counted);
        expect((await lockOf(db(), quiet(), workspaceId, first!.id)) !== null).toBe(counted < ratio);
      }),
      { numRuns: 60 }
    );
  });

  it('has the form actions refuse a reply idea and marking done only for a find that scores 50 or more', async () => {
    await fc.assert(
      fc.asyncProperty(anyScore, fc.integer({ min: 1, max: 50 }), async (score, ratio) => {
        const { community, post } = await ownerOf(score, ratio);
        const locked = refused(`This find is locked until you have done ${ratio} ordinary interactions in ${community}. You have done 0.`);
        // An open one gets past the lock to the credits a reply idea takes, which a new workspace has none of.
        expect(await post(actions.reply, {})).toEqual(score >= LINE ? locked : refused('You have no credits left. A reply idea takes 1.'));
        expect(await post(actions.done, { type: 'comment', client: '', link: '' })).toEqual(score >= LINE ? locked : { data: { did: 'done' } });
      }),
      { numRuns: 25 }
    );
  });
});
