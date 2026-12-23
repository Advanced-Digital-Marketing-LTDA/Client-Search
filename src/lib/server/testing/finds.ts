import { randomBytes, randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import { finds, workspaces } from '../db/schema.js';

/** A random value in the form of a URL hash. */
export function randomHash(): string {
  return randomBytes(32).toString('hex');
}

/** A random word of lower-case letters, so no part of it reads as a phone number. */
export function randomWord(): string {
  return Array.from(randomBytes(10), byte => String.fromCodePoint(97 + (byte % 26))).join('');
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

export async function newWorkspace(db: Database) {
  const [row] = await db.insert(workspaces).values({ name: `Workspace ${randomUUID()}` }).returning();
  if (!row) throw new Error('insert returned no workspace');
  return row;
}
