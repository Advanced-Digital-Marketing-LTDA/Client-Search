import { and, asc, desc, eq, gte, isNull, sql, type SQL } from 'drizzle-orm';
import { single } from '../db/rows.js';
import type { Queryable } from '../db/client.js';
import { findScores, notificationFinds, notifications, searches, workspaceFinds } from '../db/schema.js';
import { ofScore, goodEnough } from '../finds.js';

export type AlertChannel = (typeof notifications.$inferSelect)['channel'];

/** What a message tells of: the new finds of a search, or a client's sales tasks of a day. */
export interface Teller {
  id: string;
  workspaceId: string;
  client: boolean;
}

/** When a search was last set to tell of its finds on each channel: it tells of none that came before. */
const SINCE = { email: searches.emailSince, push: searches.notifySince, telegram: searches.notifySince } as const;

/**
 * The finds a search has to tell its user of on a channel, best first, that also meet `and`: those it brought first, at
 * or above its lowest score and smallest budgets, that no message on that channel told of yet.
 */
export async function waitingFinds(tx: Queryable, searchId: string, channel: AlertChannel, alsoMeets?: SQL): Promise<string[]> {
  const waiting = await tx
    .select({ findId: workspaceFinds.findId })
    .from(workspaceFinds)
    .innerJoin(findScores, ofScore)
    .innerJoin(searches, eq(searches.id, workspaceFinds.searchId))
    .where(
      and(
        eq(searches.id, searchId),
        // One its user opened, marked or saved is not news to them.
        eq(workspaceFinds.status, 'new'),
        isNull(workspaceFinds.savedAt),
        gte(workspaceFinds.createdAt, SINCE[channel]),
        goodEnough,
        sql`not exists (select 1 from ${notificationFinds} where ${notificationFinds.workspaceId} = ${workspaceFinds.workspaceId} and ${notificationFinds.findId} = ${workspaceFinds.findId} and ${notificationFinds.channel} = ${channel})`,
        alsoMeets
      )
    )
    .orderBy(desc(findScores.intent), asc(workspaceFinds.findId));
  return waiting.map(({ findId }) => findId);
}

/** Which finds a recorded message still tells of: its own, without those from before the search it is of was last set to tell of them, such as after it was turned off and on again. */
export const toldBy = (notificationId: string, channel: AlertChannel): SQL =>
  sql`${notificationFinds.notificationId} = ${notificationId} and not exists (select 1 from ${searches} inner join ${notifications} on ${notifications.searchId} = ${searches.id} where ${notifications.id} = ${notificationId} and ${workspaceFinds.createdAt} < ${SINCE[channel]})`;

/** Records a message that tells a workspace of these finds, before it is sent, and returns its id. */
export async function recordMessage(tx: Queryable, { id: tellerId, workspaceId, client }: Teller, channel: AlertChannel, findIds: readonly string[], now: Date): Promise<string> {
  const { id } = single(await tx.insert(notifications).values({ workspaceId, ...(client ? { clientId: tellerId } : { searchId: tellerId }), channel, createdAt: now }).returning({ id: notifications.id }));
  await tx.insert(notificationFinds).values(findIds.map(findId => ({ workspaceId, findId, channel, notificationId: id })));
  return id;
}
