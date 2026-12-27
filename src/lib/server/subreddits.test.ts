import { and, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { findRatings, findScores, searches, workspaceFinds } from './db/schema.js';
import { single } from './db/rows.js';
import { MOST_SUGGESTED, suggestedSubreddits } from './subreddits.js';
import { joinAt } from './testing/communities.js';
import { appConnection } from './testing/database.js';
import { newWorkspace, newWorkspaceFind } from './testing/finds.js';
import { captureLogs } from './testing/log-capture.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const addSearch = async (workspaceId: string, fields: Partial<typeof searches.$inferInsert> = {}) =>
  single(await db.insert(searches).values({ workspaceId, name: 'SEO', phrases: ['seo'], exclusions: [], routes: [{ provider: 'perplexity', sites: ['reddit'] }], lookBack: '24h', frequency: '1h', pausedAt: new Date(), ...fields }).returning({ id: searches.id })).id;

interface Place {
  workspaceId: string;
  searchId: string;
  /** Under reddit.com, or a whole address. */
  at?: string;
}
/** Adds a find of a search in a community, with what its user or Claude said of it, and returns its id. */
async function addFind({ workspaceId, searchId, at = '/r/localseo' }: Place, find: Partial<typeof workspaceFinds.$inferInsert> = {}, score: Partial<typeof findScores.$inferInsert> = {}) {
  const { id: findId } = await newWorkspaceFind(db, workspaceId);
  const communityId = await joinAt(db, workspaceId, at.startsWith('/') ? `https://www.reddit.com${at}/comments/0` : at, 'reddit');
  await db.update(workspaceFinds).set({ searchId, communityId, ...find }).where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, findId)));
  if (Object.keys(score).length > 0) await db.update(findScores).set(score).where(and(eq(findScores.workspaceId, workspaceId), eq(findScores.findId, findId)));
  return findId;
}
const suggested = async (workspaceId: string) => Object.fromEntries(await suggestedSubreddits(db, captureLogs().logger, workspaceId));

describe('suggestedSubreddits', () => {
  it('counts only the finds a search shows, without those its user hid or marked not relevant', async () => {
    const { id: workspaceId } = await newWorkspace(db);
    const searchId = await addSearch(workspaceId, { minScore: 60, minBudgets: [{ amount: 300, currency: 'USD', unit: 'month' }] });
    const place = { workspaceId, searchId };
    const pays = (budgetAmount: number) => ({ budgetAmount, budgetUnit: 'month', budgetCurrency: 'USD' as const });
    await addFind(place, {}, { intent: 60, ...pays(300) });
    await addFind({ ...place, at: '/r/lowscore' }, {}, { intent: 59 });
    await addFind({ ...place, at: '/r/lowpay' }, {}, pays(299));
    await addFind({ ...place, at: '/r/hidden' }, { status: 'hidden', statusBeforeHidden: 'new' });
    const rate = async (at: string, relevant: boolean) => db.insert(findRatings).values({ workspaceId, searchId, findId: await addFind({ ...place, at }), relevant, ratedAt: new Date() });
    await rate('/r/irrelevant', false);
    await rate('/r/localseo', true);
    expect(await suggested(workspaceId)).toEqual({ [searchId]: [{ name: 'localseo', finds: 2 }] });
  });

  it('keeps each search’s and each workspace’s apart, and has none for one that does not look on Reddit or has no room for more', async () => {
    const [{ id: workspaceId }, { id: other }] = [await newWorkspace(db), await newWorkspace(db)];
    const [one, two, jobs] = [await addSearch(workspaceId), await addSearch(workspaceId, { subreddits: ['localseo'] }), await addSearch(workspaceId, { routes: [{ provider: 'perplexity', sites: ['upwork'] }] })];
    const theirs = await addSearch(other);
    // Looks in as many as it may.
    const full = await addSearch(workspaceId, { subreddits: Array.from({ length: 10 }, (_, n) => `pools${n}`) });
    for (const searchId of [one, two, jobs, full]) await addFind({ workspaceId, searchId });
    await addFind({ workspaceId, searchId: two, at: '/r/seo' });
    await addFind({ workspaceId: other, searchId: theirs, at: '/r/pools' });
    expect(await suggested(workspaceId)).toEqual({ [one]: [{ name: 'localseo', finds: 1 }], [two]: [{ name: 'seo', finds: 1 }] });
  });

  it('puts the subreddits with the most first, up to five, and leaves out other sites', async () => {
    const { id: workspaceId } = await newWorkspace(db);
    const searchId = await addSearch(workspaceId);
    for (let n = 0; n < 3; n += 1) await addFind({ workspaceId, searchId, at: 'https://x.com/someone/status/1' });
    // A link may name what cannot be a subreddit.
    await addFind({ workspaceId, searchId, at: '/r/not-one' });
    await addFind({ workspaceId, searchId, at: '/r/not-one' });
    for (const name of ['ff', 'ee', 'dd', 'cc', 'bb', 'aa', 'ee']) await addFind({ workspaceId, searchId, at: `/r/${name}` });
    const names = (await suggested(workspaceId))[searchId]!;
    expect(names).toEqual([{ name: 'ee', finds: 2 }, ...['aa', 'bb', 'cc', 'dd'].map(name => ({ name, finds: 1 }))]);
    expect(names).toHaveLength(MOST_SUGGESTED);
  });
});
