import { and, count, desc, eq, not, sql, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { FIND_TYPES } from './ai/find-types.js';
import { PLATFORM_IDS } from '../search/sites.js';
import type { Database, Queryable } from './db/client.js';
import { single } from './db/rows.js';
import { actions, clientReports, clientTasks, DEFAULT_MIN_SCORE, findRatings, finds, findScores, findStatus, replyIdeas, searches, workspaceFinds } from './db/schema.js';
import { ofReport } from './reports.js';

export type FindStatus = (typeof findStatus.enumValues)[number];

/** The lists of finds: the inbox, which leaves out hidden and done ones, the finds of one status, and the saved ones. */
export const LISTS = ['inbox', 'new', 'done', 'won', 'lost', 'saved', 'hidden'] as const;
/** The lowest scores the list can be narrowed to. */
export const SCORES = ['0', '40', '50', '70', '80', '90'] as const;
/** The ways a list can be ordered besides its own, which is the newest posts first, or the last saved. */
export const ORDERS = ['score'] as const;
/** How many finds a page of the list holds. */
export const FINDS_PAGE = 25;

/** What a list of finds is asked for in the address of its page; a select left on its first choice sends an empty value. */
export const findQuery = z.object({
  show: z.enum(LISTS).default('inbox'),
  kind: z.enum(['', ...FIND_TYPES]).default(''),
  platform: z.enum(['', ...PLATFORM_IDS]).default(''),
  /** Empty for each search's own lowest score. */
  score: z.enum(['', ...SCORES]).default(''),
  search: z.union([z.literal(''), z.uuid()]).default(''),
  /** `low` for the finds left out since they pay under a smallest budget of their search. */
  budget: z.enum(['', 'low']).default(''),
  order: z.enum(['', ...ORDERS]).default(''),
  page: z.coerce.number().int().min(1).max(10_000).default(1)
});
export type FindQuery = z.infer<typeof findQuery>;

/** Whether the user marked a find done. */
const done = sql<boolean>`exists (select 1 from ${actions} where ${actions.workspaceId} = ${workspaceFinds.workspaceId} and ${actions.findId} = ${workspaceFinds.findId})`;

/** Whether a find is in the list of done ones, which holds those marked as contacted before they could be marked done too. */
const countsAsDone = sql`(${done} or ${workspaceFinds.status} = 'contacted')`;

/** Whether its user saved or acted on a find, so it stays in its lists whatever it scored or pays. */
const kept = sql`(${workspaceFinds.savedAt} is not null or ${workspaceFinds.status} not in ('new', 'opened') or ${done})`;

/** Whether a find scores high enough for the search that brought it. One whose search was deleted needs the score a new search starts with. */
const scoredEnough = sql`(${kept} or ${findScores.intent} >= coalesce(${searches.minScore}, ${DEFAULT_MIN_SCORE}))`;

/** Whether a find's search has a smallest budget in the same unit and currency as the find's that compares so with it. */
const comparesWithMinimum = (operator: '<' | '>=') => sql<boolean>`exists (select 1 from jsonb_array_elements(${searches.minBudgets}) minimum where minimum->>'unit' = ${findScores.budgetUnit} and minimum->>'currency' = ${findScores.budgetCurrency}::text and ${findScores.budgetAmount} ${sql.raw(operator)} (minimum->>'amount')::double precision)`;

/** Whether a find pays the smallest budget of its search in the same unit and currency, or more. */
const goodBudget = comparesWithMinimum('>=');

/** Whether a find does not pay under the smallest budget of its search in the same unit and currency. A budget in none of its units, or none at all, is never too small. */
const paysEnough = sql`(${kept} or not ${comparesWithMinimum('<')})`;

/** Whether a find is worth showing or telling of: it scores and pays enough for its search. */
export const goodEnough = sql`(${scoredEnough} and ${paysEnough})`;

/** The finds of a list, whatever they score. */
function listed({ show }: FindQuery): SQL {
  if (show === 'inbox') return sql`${workspaceFinds.status} <> 'hidden' and not ${countsAsDone}`;
  if (show === 'done') return sql`${workspaceFinds.status} <> 'hidden' and ${countsAsDone}`;
  return show === 'saved' ? sql`${workspaceFinds.savedAt} is not null` : eq(workspaceFinds.status, show);
}

export const shown = {
  id: finds.id,
  url: finds.url,
  site: finds.site,
  title: finds.title,
  publishedAt: finds.publishedAt,
  // Of this workspace alone: when any first found it is not told.
  foundAt: workspaceFinds.createdAt,
  kind: findScores.type,
  score: findScores.intent,
  summary: findScores.summary,
  location: findScores.location,
  budget: findScores.budget,
  goodBudget,
  status: workspaceFinds.status,
  saved: sql<boolean>`${workspaceFinds.savedAt} is not null`,
  done,
  search: searches.name
};

const isOf = (workspaceId: string, findId: string) => and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, findId));
/** Ties a workspace's find to its score. */
export const ofScore = and(eq(findScores.workspaceId, workspaceFinds.workspaceId), eq(findScores.findId, workspaceFinds.findId));

/** The order of a list: the highest scores first when asked, then the newest posts first, or for the saved list the last saved first. */
function orderOf({ show, order }: FindQuery): SQL[] {
  const newest = show === 'saved' ? desc(workspaceFinds.savedAt) : desc(sql`coalesce(${finds.publishedAt}, ${workspaceFinds.createdAt})`);
  return [...(order === 'score' ? [desc(findScores.intent)] : []), newest, desc(finds.id)];
}

/** The finds of a list narrowed to a kind, a platform and a search, whatever they score or pay. */
const narrowedTo = (workspaceId: string, query: FindQuery) =>
  and(eq(workspaceFinds.workspaceId, workspaceId), listed(query), query.kind === '' ? undefined : eq(findScores.type, query.kind), query.platform === '' ? undefined : eq(finds.site, query.platform), query.search === '' ? undefined : eq(workspaceFinds.searchId, query.search));

/** How many finds a list leaves out: for their score, counted only for an empty list, for their budget, and for both, counted only when nothing else is. */
async function leftOutOf(db: Queryable, { budget }: FindQuery, { narrowed, scores }: { narrowed: SQL | undefined; scores: SQL }, empty: boolean) {
  const countOf = async (which: SQL | undefined) => single(await db.select({ count: count() }).from(workspaceFinds).innerJoin(finds, eq(finds.id, workspaceFinds.findId)).innerJoin(findScores, ofScore).leftJoin(searches, eq(searches.id, workspaceFinds.searchId)).where(and(narrowed, which))).count;
  if (budget === 'low') return { lower: empty ? await countOf(not(paysEnough)) : 0, lowBudget: 0, neither: 0 };
  const lower = empty ? await countOf(paysEnough) : 0;
  const lowBudget = await countOf(and(scores, not(paysEnough)));
  const none = empty && lower + lowBudget === 0;
  return { lower, lowBudget, neither: none ? await countOf(and(not(scores), not(paysEnough))) : 0 };
}

/** One page of a workspace's finds, with how many more only score or pay too little to be in it. */
export async function findsOf(db: Queryable, logger: Logger, workspaceId: string, query: FindQuery) {
  const { score, budget, page } = query;
  const narrowed = narrowedTo(workspaceId, query);
  const scores = score === '' ? scoredEnough : sql`${findScores.intent} >= ${Number(score)}`;
  const rows = await db
    .select(shown)
    .from(workspaceFinds)
    .innerJoin(finds, eq(finds.id, workspaceFinds.findId))
    .innerJoin(findScores, ofScore)
    .leftJoin(searches, eq(searches.id, workspaceFinds.searchId))
    .where(and(narrowed, scores, budget === 'low' ? not(paysEnough) : paysEnough))
    .orderBy(...orderOf(query))
    .limit(FINDS_PAGE + 1)
    .offset((page - 1) * FINDS_PAGE);
  const found = rows.slice(0, FINDS_PAGE);
  const leftOut = await leftOutOf(db, query, { narrowed, scores }, found.length === 0 && page === 1);
  logger.debug({ workspaceId, ...query, found: found.length, ...leftOut }, 'Finds listed');
  return { finds: found, more: rows.length > FINDS_PAGE, ...leftOut };
}
export type ListedFind = Awaited<ReturnType<typeof findsOf>>['finds'][number];

/** Logs whether a change reached the workspace's find, and returns it. */
function changed(logger: Logger, workspaceId: string, findId: string, change: string, rows: readonly unknown[]): boolean {
  logger.debug({ workspaceId, findId, change, found: rows.length > 0 }, 'Find changed');
  return rows.length > 0;
}

/** A workspace's find with its user's notes, what they did about it, the client's name in the final report that is in, the client it is for, their mark for the search that brought it and its reply idea, marked as opened when it was new, or null when the workspace has no such find. */
export async function openFind(db: Database, logger: Logger, workspaceId: string, findId: string, now: Date) {
  const opened = await db.update(workspaceFinds).set({ status: 'opened', updatedAt: now }).where(and(isOf(workspaceId, findId), eq(workspaceFinds.status, 'new'))).returning({ findId: workspaceFinds.findId });
  const [find] = await db
    .select({ ...shown, notes: workspaceFinds.notes, valueWonCents: workspaceFinds.valueWonCents, relevant: findRatings.relevant, reply: replyIdeas.text, action: { type: actions.type, clientId: actions.clientId, ownUrl: actions.ownUrl, doneAt: actions.doneAt }, reportedAs: clientReports.clientName, forClient: sql<string | null>`coalesce(${clientTasks.clientId}, ${searches.clientId})` })
    .from(workspaceFinds)
    .innerJoin(finds, eq(finds.id, workspaceFinds.findId))
    .innerJoin(findScores, ofScore)
    .leftJoin(searches, eq(searches.id, workspaceFinds.searchId))
    .leftJoin(findRatings, and(eq(findRatings.searchId, workspaceFinds.searchId), eq(findRatings.findId, workspaceFinds.findId)))
    .leftJoin(replyIdeas, and(eq(replyIdeas.workspaceId, workspaceFinds.workspaceId), eq(replyIdeas.findId, workspaceFinds.findId)))
    .leftJoin(actions, and(eq(actions.workspaceId, workspaceFinds.workspaceId), eq(actions.findId, workspaceFinds.findId)))
    .leftJoin(clientReports, ofReport)
    .leftJoin(clientTasks, and(eq(clientTasks.workspaceId, workspaceFinds.workspaceId), eq(clientTasks.findId, workspaceFinds.findId)))
    .where(isOf(workspaceId, findId));
  logger.debug({ workspaceId, findId, found: find !== undefined, wasNew: opened.length > 0 }, 'Find opened');
  return find ?? null;
}

/** The search that brought a workspace's find, or null when either is gone. */
export async function searchThatFound(db: Queryable, logger: Logger, workspaceId: string, findId: string): Promise<string | null> {
  const [find] = await db.select({ searchId: workspaceFinds.searchId }).from(workspaceFinds).where(isOf(workspaceId, findId));
  const searchId = find?.searchId ?? null;
  logger.debug({ workspaceId, findId, searchId }, 'Search of a find read');
  return searchId;
}

/** Saves a workspace's find, which keeps it for good, or unsaves it. Saving one again keeps when it was saved. False when the workspace has no such find. */
export async function keepFind(db: Queryable, logger: Logger, workspaceId: string, findId: string, keep: boolean, now: Date): Promise<boolean> {
  const savedAt = keep ? sql`coalesce(${workspaceFinds.savedAt}, ${now})` : null;
  return changed(logger, workspaceId, findId, keep ? 'save' : 'unsave', await db.update(workspaceFinds).set({ savedAt, updatedAt: now }).where(isOf(workspaceId, findId)).returning({ findId: workspaceFinds.findId }));
}

/** What a user records of a find: where it stands and, on its own page, their notes and what it brought in. */
export interface FindMarks {
  status: Exclude<FindStatus, 'new'>;
  notes?: string | null;
  valueWonCents?: number | null;
}

/** Records what the user marked on a workspace's find. A hidden one keeps where it stood before. False when the workspace has no such find. The logs never hold the notes or the value. */
export async function markFind(db: Queryable, logger: Logger, workspaceId: string, findId: string, marks: FindMarks, now: Date): Promise<boolean> {
  const { status, statusBeforeHidden: before } = workspaceFinds;
  const statusBeforeHidden = marks.status === 'hidden' ? sql`case when ${status} = 'hidden' then ${before} else ${status} end` : null;
  return changed(logger, workspaceId, findId, marks.status, await db.update(workspaceFinds).set({ ...marks, statusBeforeHidden, updatedAt: now }).where(isOf(workspaceId, findId)).returning({ findId: workspaceFinds.findId }));
}

/** Puts a workspace's hidden find back where it stood; one that is not hidden stays as it is. False when the workspace has no such find. */
export async function unhideFind(db: Queryable, logger: Logger, workspaceId: string, findId: string, now: Date): Promise<boolean> {
  const { status, statusBeforeHidden: before } = workspaceFinds;
  return changed(logger, workspaceId, findId, 'unhide', await db.update(workspaceFinds).set({ status: sql`coalesce(${before}, ${status})`, statusBeforeHidden: null, updatedAt: now }).where(isOf(workspaceId, findId)).returning({ findId: workspaceFinds.findId }));
}

/** The longest notes a find may have, in characters. */
export const NOTES_LIMIT = 5_000;
/** The most a find may bring in, in dollars. */
export const MOST_WON = 20_000_000;

/** An amount in dollars as people write it. */
const DOLLARS = /^\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/;

/** What the form on a find's page must hold. */
export const findForm = z.object({
  status: z.enum(['opened', 'contacted', 'won', 'lost', 'hidden'], 'Pick where it stands.'),
  notes: z
    .string()
    // A form sends a line break as two characters, which the page counts as one.
    .overwrite(text => text.replaceAll('\r\n', '\n'))
    .trim()
    .max(NOTES_LIMIT, `Use ${NOTES_LIMIT.toLocaleString('en')} characters or fewer.`)
    .transform(text => (text === '' ? null : text)),
  value: z
    .string()
    .trim()
    .refine(text => text === '' || DOLLARS.test(text), 'Use an amount in dollars, such as 1,200 or 1200.50.')
    .transform(text => (text === '' ? null : Math.round(Number(text.replace(/[$,]/g, '')) * 100)))
    .refine(cents => cents === null || cents <= MOST_WON * 100, `Use $${MOST_WON.toLocaleString('en')} or less.`)
});
