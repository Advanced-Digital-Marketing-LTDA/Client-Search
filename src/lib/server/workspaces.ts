import type { RequestEvent } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { LANGUAGES, type Language } from '../search/languages.js';
import { signedIn } from './auth/requests.js';
import type { Queryable } from './db/client.js';
import { memberships, workspaces } from './db/schema.js';
import { webDatabase } from './db/web.js';
import { httpError } from './http-error.js';

export interface OwnedWorkspace {
  id: string;
  name: string;
  /** Whether it has the lifetime plan, bought or free. */
  lifetime: boolean;
  /** Whether it had its free preview of a search. */
  previewed: boolean;
  /** Whether stealth mode is on. */
  stealth: boolean;
  /** The language its new searches start with. */
  searchLanguage: Language;
}

/**
 * The workspace a user owns, or null for one who only belongs to another's. Sign-up gives each user one; a user who
 * owns several fails loudly, so a page never changes one it picked at random.
 */
export async function ownedWorkspaceOf(db: Queryable, logger: Logger, userId: string): Promise<OwnedWorkspace | null> {
  const rows = await db
    .select({ id: workspaces.id, name: workspaces.name, lifetimeAt: workspaces.lifetimeAt, previewedAt: workspaces.previewedAt, stealthSince: workspaces.stealthSince, searchLanguage: workspaces.searchLanguage })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(and(eq(memberships.userId, userId), eq(memberships.role, 'owner')));
  if (rows.length > 1) {
    logger.error({ userId, owned: rows.length }, 'User owns more than one workspace');
    throw new Error(`User ${userId} owns ${rows.length} workspaces; a page that changes one must name it`);
  }
  const [row] = rows;
  logger.debug({ userId, workspaceId: row?.id ?? null }, 'Owned workspace read');
  return row ? { id: row.id, name: row.name, lifetime: row.lifetimeAt !== null, previewed: row.previewedAt !== null, stealth: row.stealthSince !== null, searchLanguage: row.searchLanguage } : null;
}

/** A language as a form holds it. */
export const languageField = z.enum(LANGUAGES, 'Pick a language from the list.');

/** Sets the language a workspace's new searches start with. Those it saved keep theirs. Throws, after logging, when there is no such workspace. */
export async function setSearchLanguage(db: Queryable, logger: Logger, workspaceId: string, language: Language): Promise<void> {
  const updated = await db.update(workspaces).set({ searchLanguage: language }).where(eq(workspaces.id, workspaceId)).returning({ id: workspaces.id });
  if (updated.length === 0) {
    logger.error({ workspaceId }, 'Search language not saved: no such workspace');
    throw new Error(`Search language not saved: workspace ${workspaceId} does not exist`);
  }
  logger.debug({ workspaceId, language }, 'Search language saved');
}

/** Whether a user belongs to a workspace, their own or another's. */
export async function inWorkspace(db: Queryable, userId: string): Promise<boolean> {
  return (await db.select({ workspaceId: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, userId)).limit(1)).length > 0;
}

/** The workspace the signed-in user owns, whose searches, finds or plan only they may see and change. A member of another's is refused. */
export async function ownWorkspace(event: Pick<RequestEvent, 'locals'>, what: 'searches' | 'finds' | 'clients' | 'communities' | 'map searches' | 'Instagram searches' | 'job searches' | 'plan and credits' | 'usage'): Promise<OwnedWorkspace> {
  const { user } = signedIn(event);
  const workspace = await ownedWorkspaceOf(webDatabase().db, event.locals.log, user.id);
  if (workspace) return workspace;
  event.locals.log.warn({ userId: user.id, what }, 'Refused: the user owns no workspace');
  httpError(event.locals, 403, `Only the workspace’s owner can see and change its ${what}.`);
}
