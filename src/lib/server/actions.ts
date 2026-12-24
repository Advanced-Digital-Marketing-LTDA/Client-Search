import { and, eq, isNull, sql, type AnyColumn } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { dayAt } from './alerts/schedule.js';
import type { Books } from './billing/desk.js';
import type { Queryable } from './db/client.js';
import { actions, actionType, clients, communityPosts, findScores, findStatus, workspaceFinds, workspaces } from './db/schema.js';
import { isFinal } from './reports.js';

export type ActionType = (typeof actionType.enumValues)[number];

/** The longest link to the user's own comment, bid or post, in characters. */
export const LINK_LIMIT = 2_000;

// Control characters are refused: the database cannot hold a zero byte, and browsers drop line breaks from an address.
const webLink = z.string().max(LINK_LIMIT).regex(/^\P{Cc}*$/u).pipe(z.url({ protocol: /^https?$/, hostname: /\./ }));

/** What the form that marks a find done must hold; an empty client or link is none. */
export const actionForm = z.object({
  type: z.enum(actionType.enumValues, 'Pick what you did.'),
  client: z
    .string()
    .refine(id => id === '' || z.uuid().safeParse(id).success, 'Pick a client from the list.')
    .transform(id => id || null),
  link: z
    .string()
    .trim()
    .refine(url => url === '' || webLink.safeParse(url).success, `Use the full link, starting with https://, in ${LINK_LIMIT.toLocaleString('en')} characters or fewer.`)
    .transform(url => url || null)
});

/** Where a find stands once it is marked done: one that was new, or marked as contacted before finds could be marked done, is opened. */
const doneFrom = (status: AnyColumn) => sql`case when ${status} in ('new', 'contacted') then 'opened'::${sql.identifier(findStatus.enumName)} else ${status} end`;

/** What a user did about a find or an ordinary post. */
export interface DoneFields {
  type: ActionType;
  clientId: string | null;
  ownUrl: string | null;
}

/** A workspace's find. */
interface OwnFind {
  workspaceId: string;
  findId: string;
}

/** A workspace's ordinary post of a community. */
export interface OwnPost {
  workspaceId: string;
  postId: string;
}

/** What something was done about: a find, which makes it a sales action, or an ordinary post. */
export type Target = OwnFind | OwnPost;
const isOf = (target: Target) => and(eq(actions.workspaceId, target.workspaceId), 'findId' in target ? eq(actions.findId, target.findId) : eq(actions.postId, target.postId));

/** Holds a workspace's ordinary post, so two changes at once follow each other. One its user took off the list counts as none. */
export const holdPost = async (tx: Queryable, { workspaceId, postId }: OwnPost): Promise<boolean> =>
  (await tx.select({ id: communityPosts.id }).from(communityPosts).where(and(eq(communityPosts.workspaceId, workspaceId), eq(communityPosts.id, postId), isNull(communityPosts.dismissedAt))).for('update')).length > 0;

/** Holds a workspace, so none of its reports is made meanwhile. Before anything of it, as everywhere, so this and the deletion of the account cannot deadlock. */
const holdWorkspace = (tx: Queryable, workspaceId: string) => tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('key share');

/** The time zone of the client something was done for, which is held; null when it was for none, and undefined when the workspace has no such client. */
async function zoneOf(tx: Queryable, workspaceId: string, clientId: string | null): Promise<string | null | undefined> {
  if (clientId === null) return null;
  const [client] = await tx.select({ timeZone: clients.timeZone }).from(clients).where(and(eq(clients.id, clientId), eq(clients.workspaceId, workspaceId))).for('key share');
  return client?.timeZone;
}

/** Holds a workspace's find, so two changes at once follow each other. False when it has none, or one without a score, which no page or report shows. */
async function holdFind(tx: Queryable, { workspaceId, findId }: OwnFind): Promise<boolean> {
  const held = await tx
    .select({ findId: workspaceFinds.findId })
    .from(workspaceFinds)
    .innerJoin(findScores, and(eq(findScores.workspaceId, workspaceFinds.workspaceId), eq(findScores.findId, workspaceFinds.findId)))
    .where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, findId)))
    .for('no key update', { of: workspaceFinds });
  return held.length > 0;
}

/** Holds what something is done about. False when the workspace has none. */
const holdTarget = (tx: Queryable, target: Target) => ('findId' in target ? holdFind(tx, target) : holdPost(tx, target));

/** Opens a find that is done, so it is no sales task later, also once it is unhidden. */
const openDone = (tx: Queryable, { workspaceId, findId }: OwnFind, now: Date) =>
  tx
    .update(workspaceFinds)
    .set({ status: doneFrom(workspaceFinds.status), statusBeforeHidden: doneFrom(workspaceFinds.statusBeforeHidden), updatedAt: now })
    .where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, findId)));

/** When something was done, by the clock and by the date where its client is, which is null when it was for none. What was done for the same client keeps its day, and so its report, also when the client's time zone was changed since. */
function doneOn(before: typeof actions.$inferSelect | undefined, { clientId, zone, now }: { clientId: string | null; zone: string | null; now: Date }): { doneAt: Date; day: string | null } {
  if (before?.clientId === clientId) return { doneAt: before.doneAt, day: before.day };
  const doneAt = before?.doneAt ?? now;
  return { doneAt, day: zone === null ? null : dayAt(doneAt, zone) };
}

/**
 * Marks a workspace's find or ordinary post done now, or changes what was said of it and keeps when it was done. Refused
 * as 'missing' or 'no-client' when the workspace has no such find, post or client, as 'final' when it is in a client's
 * report, and as 'client-final' when that month's report of the client it would move to is made. The logs never hold the link.
 */
export async function markDone({ db, logger, now }: Books, target: Target, { type, clientId, ownUrl }: DoneFields): Promise<'done' | 'missing' | 'no-client' | 'final' | 'client-final'> {
  const { workspaceId } = target;
  const result = await db.transaction(async tx => {
    await holdWorkspace(tx, workspaceId);
    const zone = await zoneOf(tx, workspaceId, clientId);
    if (zone === undefined) return 'no-client';
    if (!(await holdTarget(tx, target))) return 'missing';
    const [before] = await tx.select().from(actions).where(isOf(target));
    if (await isFinal(tx, before)) return 'final';
    const fields = { type, clientId, ownUrl, ...doneOn(before, { clientId, zone, now }) };
    if (await isFinal(tx, fields)) return 'client-final';
    if ('findId' in target) await openDone(tx, target, now);
    await tx.insert(actions).values({ ...target, ...fields }).onConflictDoUpdate({ target: [actions.workspaceId, 'findId' in target ? actions.findId : actions.postId], set: fields });
    return 'done';
  });
  logger.debug({ ...target, clientId, type, linked: ownUrl !== null, result }, 'Tried to mark done');
  return result;
}

/** Forgets what a user did about a workspace's find or ordinary post. Refused as 'missing' when it was not marked done, and as 'final' when it is in a client's report. */
export async function undoDone(db: Queryable, logger: Logger, target: Target): Promise<'undone' | 'missing' | 'final'> {
  const result = await db.transaction(async tx => {
    await holdWorkspace(tx, target.workspaceId);
    const [action] = await tx.select().from(actions).where(isOf(target)).for('update');
    if (!action) return 'missing';
    if (await isFinal(tx, action)) return 'final';
    await tx.delete(actions).where(eq(actions.id, action.id));
    return 'undone';
  });
  logger.debug({ ...target, result }, 'Not done any more');
  return result;
}
