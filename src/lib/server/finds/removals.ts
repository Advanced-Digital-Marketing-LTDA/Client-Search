import { eq, inArray } from 'drizzle-orm';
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
  /** Whether the link or handle was already on the list. */
  alreadyListed: boolean;
  /** Stored finds deleted with it, saved ones included: the person's right to erasure comes before a user's save. */
  findsDeleted: number;
}

/**
 * Puts a link or handle on the removal list and deletes the stored find for a link, from every workspace. Only the hash
 * is kept, and the log names neither. A handle's existing finds are matched when finds record their author.
 */
export async function removeFromClientSearch(db: Database, logger: Logger, target: RemovalTarget): Promise<RemovalResult> {
  const hash = removalHash(target);
  const result = await db.transaction(async tx => {
    const listed = await tx.insert(removals).values({ hash, kind: target.kind }).onConflictDoNothing().returning({ hash: removals.hash });
    if (target.kind === 'handle') return { alreadyListed: listed.length === 0, findsDeleted: 0 };
    await tx.delete(workspaceFinds).where(inArray(workspaceFinds.findId, tx.select({ id: finds.id }).from(finds).where(eq(finds.urlHash, hash))));
    const deleted = await tx.delete(finds).where(eq(finds.urlHash, hash)).returning({ id: finds.id });
    return { alreadyListed: listed.length === 0, findsDeleted: deleted.length };
  });
  // A handle's hash can be reversed by trying public handles, so the log never names what was removed.
  logger.info({ kind: target.kind, ...result }, 'Removal request applied');
  return result;
}
