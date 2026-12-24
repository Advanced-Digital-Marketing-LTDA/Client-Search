import { randomBytes, randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import { billingAccounts, finds, findScores, workspaceFinds, workspaces } from '../db/schema.js';

/** A random value in the form of a URL hash. */
export function randomHash(): string {
  return randomBytes(32).toString('hex');
}

/** A random word of consonants, so no part of it reads as a phone number, or as a surname such as those that end in "ov" or "ez". */
export function randomWord(): string {
  return Array.from(randomBytes(12), byte => 'bcdfghjklmnpqrst'.charAt(byte % 16)).join('');
}

/** A find with a unique link, first seen now unless a time is given. */
export async function newFind(db: Database, { urlHash = randomHash(), firstSeenAt }: { urlHash?: string; firstSeenAt?: Date } = {}) {
  const [row] = await db
    .insert(finds)
    .values({ url: `https://example.com/${urlHash}`, urlHash, site: 'example.com', title: 'Need a pool builder', snippet: 'Looking for quotes', firstSeenAt })
    .returning();
  if (!row) throw new Error('insert returned no find');
  return row;
}

/** A new find that a workspace has, with its score, as a run of a search leaves it. */
export async function newWorkspaceFind(db: Database, workspaceId: string, firstSeenAt?: Date) {
  const find = await newFind(db, { firstSeenAt });
  await db.insert(workspaceFinds).values({ workspaceId, findId: find.id });
  await db.insert(findScores).values({ workspaceId, findId: find.id, type: 'request', intent: 90, summary: 'Wants a pool.', scoredAt: new Date() });
  return find;
}

export async function newWorkspace(db: Database) {
  const [row] = await db.insert(workspaces).values({ name: `Workspace ${randomUUID()}` }).returning();
  if (!row) throw new Error('insert returned no workspace');
  return row;
}

/** Gives a workspace the monthly plan, paid unless told otherwise, with none of its credits. */
export async function givePlan(db: Database, workspaceId: string, subscriptionStatus = 'active') {
  await db.insert(billingAccounts).values({ workspaceId, customerId: `cus_${randomUUID()}`, subscriptionId: `sub_${randomUUID()}`, subscriptionStatus, renewsAt: new Date() });
}
