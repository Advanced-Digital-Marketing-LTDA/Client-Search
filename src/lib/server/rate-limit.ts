import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from './db/client.js';
import { single } from './db/rows.js';
import { rateLimits } from './db/schema.js';

/** A cap of `max` requests per caller in a fixed window of `windowMs`, which opens at the first request after the last one closed. */
export interface Limit {
  name: string;
  max: number;
  windowMs: number;
}

export type LimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number; firstRefusal: boolean };

/** The stored key: a hash of the limit and the caller, so no address or email is kept. */
export function limitKey(limit: Limit, subject: string): string {
  return createHash('sha256').update(`${limit.name}\n${subject}`).digest('hex');
}

/** Counts one request against a limit in a single statement, so requests that arrive together are all counted. */
export async function hitLimit(db: Database, logger: Logger, limit: Limit, subject: string, now: Date): Promise<LimitResult> {
  const expired = sql`${rateLimits.windowStartedAt} <= ${new Date(now.getTime() - limit.windowMs)}`;
  const row = single(
    await db
      .insert(rateLimits)
      .values({ key: limitKey(limit, subject), windowStartedAt: now, hits: 1 })
      .onConflictDoUpdate({
        target: rateLimits.key,
        set: {
          windowStartedAt: sql`case when ${expired} then excluded.window_started_at else ${rateLimits.windowStartedAt} end`,
          hits: sql`case when ${expired} then 1 else ${rateLimits.hits} + 1 end`
        }
      })
      .returning({ hits: rateLimits.hits, windowStartedAt: rateLimits.windowStartedAt })
  );
  if (row.hits <= limit.max) {
    logger.debug({ limit: limit.name, hits: row.hits }, 'Rate limit counted');
    return { allowed: true };
  }
  const retryAfterSeconds = Math.ceil((row.windowStartedAt.getTime() + limit.windowMs - now.getTime()) / 1000);
  logger.warn({ limit: limit.name, hits: row.hits, retryAfterSeconds }, 'Rate limit reached');
  return { allowed: false, retryAfterSeconds, firstRefusal: row.hits === limit.max + 1 };
}
