import { and, eq, sql, type AnyColumn } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { dayAt } from './alerts/schedule.js';
import type { Books } from './billing/desk.js';
import type { Queryable } from './db/client.js';
import { actions, actionType, clients, findStatus, workspaceFinds, workspaces } from './db/schema.js';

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

/** What a user did about a find. */
export interface DoneFields {
  type: ActionType;
  clientId: string | null;
  ownUrl: string | null;
}

/** A workspace's find. */
export interface OwnFind {
  workspaceId: string;
  findId: string;
}

/**
 * Marks a workspace's find done now, or changes what was said of it and keeps when it was done. Refused as 'no-find' or
 * 'no-client' when the workspace has no such find or client. The logs never hold the link.
 */
export async function markDone({ db, logger, now }: Books, { workspaceId, findId }: OwnFind, { type, clientId, ownUrl }: DoneFields): Promise<'done' | 'no-find' | 'no-client'> {
  const result = await db.transaction(async tx => {
    // Before the client and the find, as everywhere, so this and the deletion of the account cannot deadlock.
    await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('key share');
    const [client] = clientId === null ? [] : await tx.select({ timeZone: clients.timeZone }).from(clients).where(and(eq(clients.id, clientId), eq(clients.workspaceId, workspaceId))).for('key share');
    if (clientId !== null && !client) return 'no-client';
    // Holds the find, so two changes at once follow each other, and makes sure it is no sales task later, also once it is unhidden.
    const held = await tx
      .update(workspaceFinds)
      .set({ status: doneFrom(workspaceFinds.status), statusBeforeHidden: doneFrom(workspaceFinds.statusBeforeHidden), updatedAt: now })
      .where(and(eq(workspaceFinds.workspaceId, workspaceId), eq(workspaceFinds.findId, findId)))
      .returning({ findId: workspaceFinds.findId });
    if (held.length === 0) return 'no-find';
    const [before] = await tx.select({ doneAt: actions.doneAt }).from(actions).where(and(eq(actions.workspaceId, workspaceId), eq(actions.findId, findId)));
    const doneAt = before?.doneAt ?? now;
    const fields = { type, clientId, ownUrl, doneAt, day: client ? dayAt(doneAt, client.timeZone) : null };
    await tx.insert(actions).values({ workspaceId, findId, ...fields }).onConflictDoUpdate({ target: [actions.workspaceId, actions.findId], set: fields });
    return 'done';
  });
  logger.debug({ workspaceId, findId, clientId, type, linked: ownUrl !== null, result }, 'Tried to mark a find done');
  return result;
}

/** Forgets what a user did about a workspace's find. False when it was not marked done. */
export async function undoDone(db: Queryable, logger: Logger, workspaceId: string, findId: string): Promise<boolean> {
  const gone = await db.delete(actions).where(and(eq(actions.workspaceId, workspaceId), eq(actions.findId, findId))).returning({ id: actions.id });
  logger.debug({ workspaceId, findId, found: gone.length > 0 }, 'Find not done any more');
  return gone.length > 0;
}
