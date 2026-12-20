import { randomBytes, randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import { finds, workspaces } from '../db/schema.js';

/** A random value in the form of a URL hash. */
export function randomHash(): string {
  return randomBytes(32).toString('hex');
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
