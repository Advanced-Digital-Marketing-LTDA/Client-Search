import { and, eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { markDone } from './actions.js';
import { guarded, joinCommunities, lockOf, ordinaryNeeded, platformsOf, setRatio, setStealth } from './communities.js';
import { connect, type Connection } from './db/client.js';
import { findScores, workspaceFinds } from './db/schema.js';
import { addPost } from './testing/communities.js';
import { newWorkspace, newWorkspaceFind, randomHash } from './testing/finds.js';
import { captureLogs } from './testing/log-capture.js';

let connection: Connection;
beforeAll(() => {
  connection = connect(inject('databaseUrl'), captureLogs().logger, { applicationName: 'stealth-score-test' });
});
afterAll(() => connection.pool.end());

const db = () => connection.db;
const quiet = () => captureLogs().logger;

/** Any score, with the ones around the line drawn often. */
const score = fc.oneof(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 47, max: 52 }));
const LINE = 50;

/** A workspace in stealth mode with finds of these scores in one subreddit, which takes `ratio` ordinary interactions. */
async function stealthWith(scores: readonly number[], ratio: number) {
  const { id: workspaceId } = await newWorkspace(db());
  await setStealth({ db: db(), logger: quiet(), now: new Date() }, workspaceId, true);
  const place = { url: `https://www.reddit.com/r/pools/comments/${randomHash()}`, site: 'web' };
  const communityId = (await joinCommunities(db(), quiet(), [{ ...place, workspaceIds: [workspaceId] }]))(workspaceId, place)!;
  expect(await setRatio(db(), quiet(), { workspaceId, platform: 'reddit.com/r/pools', ratio })).toBe(true);
  const finds = [];
  for (const intent of scores) {
    const find = await newWorkspaceFind(db(), workspaceId);
    await db().update(workspaceFinds).set({ communityId }).where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, find.id)));
    await db().update(findScores).set({ intent }).where(and(eq(findScores.workspaceId, workspaceId), eq(findScores.findId, find.id)));
    finds.push(find);
  }
  return { workspaceId, communityId, finds };
}

let clock = Date.parse('2026-12-01T00:00:00Z');
/** Marks a find or an ordinary post done, each later than the one before. */
const done = async (workspaceId: string, target: { findId: string } | { postId: string }) => {
  const marked = await markDone({ db: db(), logger: quiet(), now: new Date((clock += 60_000)) }, { workspaceId, ...target }, { type: 'comment', clientId: null, ownUrl: null });
  expect(marked).toBe('done');
};
const takePart = async (workspaceId: string, communityId: string, times: number) => {
  for (let i = 0; i < times; i++) await done(workspaceId, { postId: await addPost(db(), { workspaceId, communityId }, randomHash()) });
};

describe('stealth mode and the score of a find', () => {
  it('locks exactly the finds that score 50 or more, until enough ordinary interactions are done', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(score, { minLength: 1, maxLength: 4 }), fc.integer({ min: 1, max: 4 }), fc.nat(3), async (scores, ratio, before) => {
        const ordinary = before % ratio;
        const { workspaceId, communityId, finds } = await stealthWith(scores, ratio);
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
    const step = fc.oneof(fc.constant(null), score);
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8 }), fc.integer({ min: 50, max: 100 }), fc.integer({ min: 1, max: 4 }), async (steps, waiting, ratio) => {
        const replied = steps.filter(intent => intent !== null);
        const { workspaceId, communityId, finds } = await stealthWith([waiting, ...replied], ratio);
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
});
