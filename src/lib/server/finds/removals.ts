import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../db/client.js';
import { finds, removals, workspaceFinds } from '../db/schema.js';
import { sha256Hex } from '../hash.js';
import { normalizeUrl } from './url.js';

/** What a person asked to keep out of ClientSearch: one post's link, or every post by one handle. */
export type RemovalTarget = { kind: 'url' | 'handle'; normalized: string };

/** A handle as people write it on Reddit, X, Bluesky, Mastodon or Hacker News, once its @ or u/ is dropped. */
const HANDLE = /^[a-z0-9_][a-z0-9._-]{0,99}(?:@[a-z0-9-]+(?:\.[a-z0-9-]+)+)?$/;

/** Reads the removal form's one field: an http or https link, or a handle such as @name, u/name or name@instance.social. */
export function removalTarget(value: string): RemovalTarget | undefined {
  const link = normalizeUrl(value);
  if (link !== undefined) return { kind: 'url', normalized: link };
  const handle = value.trim().toLowerCase().replace(/^@/, '').replace(/^\/?u\//, '');
  return HANDLE.test(handle) ? { kind: 'handle', normalized: handle } : undefined;
}

/** The hash the removal list keeps: the SHA-256 of the normalized form, so a link's equals its find's url_hash. */
export function removalHash(target: RemovalTarget): string {
  return sha256Hex(target.normalized);
}

export interface RemovalResult {
  /** Whether the link or handle was already on the list, waiting for review or confirmed. */
  alreadyListed: boolean;
}

/**
 * Puts a link or handle on the removal list to wait for an admin, with what the person typed so the admin can judge
 * it. The find is not deleted yet, and the log names neither the target nor its hash.
 */
export async function requestRemoval(db: Database, logger: Logger, target: RemovalTarget): Promise<RemovalResult> {
  const listed = await db
    .insert(removals)
    .values({ hash: removalHash(target), kind: target.kind, status: 'pending', target: target.normalized })
    .onConflictDoNothing()
    .returning({ hash: removals.hash });
  const result = { alreadyListed: listed.length === 0 };
  logger.info({ kind: target.kind, ...result }, 'Removal requested');
  return result;
}

export interface PendingRemoval {
  hash: string;
  kind: RemovalTarget['kind'];
  target: string;
  requestedAt: Date;
  /** How many workspaces saved the link's find, so the admin sees what confirming deletes. */
  savedBy: number;
}

/** The requests waiting for an admin, oldest first. */
export async function pendingRemovals(db: Database): Promise<PendingRemoval[]> {
  const savedBy = sql<number>`(select count(*)::int from ${workspaceFinds} join ${finds} on ${finds.id} = ${workspaceFinds.findId} where ${finds.urlHash} = ${removals.hash} and ${workspaceFinds.savedAt} is not null and ${removals.kind} = 'url')`;
  const rows = await db
    .select({ hash: removals.hash, kind: removals.kind, target: removals.target, requestedAt: removals.createdAt, savedBy })
    .from(removals)
    .where(eq(removals.status, 'pending'))
    .orderBy(asc(removals.createdAt), asc(removals.hash));
  // The check constraint keeps a target on every pending row.
  return rows.map(row => ({ ...row, target: row.target! }));
}

/**
 * Confirms a request: keeps only its hash and deletes the link's find from every workspace, saved ones included,
 * because the person's right to erasure comes before a user's save. A handle's finds are matched when finds record
 * their author. Undefined when no request is waiting under that hash.
 */
export async function confirmRemoval(db: Database, logger: Logger, hash: string, adminId: string, now = new Date()) {
  const result = await db.transaction(async tx => {
    const [decided] = await tx
      .update(removals)
      .set({ status: 'confirmed', target: null, decidedAt: now, decidedBy: adminId })
      .where(and(eq(removals.hash, hash), eq(removals.status, 'pending')))
      .returning({ kind: removals.kind });
    if (!decided) return undefined;
    if (decided.kind === 'handle') return { kind: decided.kind, findsDeleted: 0 };
    await tx.delete(workspaceFinds).where(inArray(workspaceFinds.findId, tx.select({ id: finds.id }).from(finds).where(eq(finds.urlHash, hash))));
    const deleted = await tx.delete(finds).where(eq(finds.urlHash, hash)).returning({ id: finds.id });
    return { kind: decided.kind, findsDeleted: deleted.length };
  });
  if (!result) return notFound(logger, adminId);
  logger.info({ ...result, decidedBy: adminId }, 'Removal confirmed');
  return result;
}

/** Rejects a request that waits for review: it leaves the list, so the post stays. Undefined when none waits under that hash. */
export async function rejectRemoval(db: Database, logger: Logger, hash: string, adminId: string) {
  const [rejected] = await db
    .delete(removals)
    .where(and(eq(removals.hash, hash), eq(removals.status, 'pending')))
    .returning({ kind: removals.kind });
  if (!rejected) return notFound(logger, adminId);
  logger.info({ kind: rejected.kind, decidedBy: adminId }, 'Removal rejected');
  return { kind: rejected.kind };
}

function notFound(logger: Logger, adminId: string): undefined {
  logger.warn({ decidedBy: adminId }, 'Removal to decide not found');
  return undefined;
}
