import { lt, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { closingAfter, connect, type Database } from './db/client.js';
import { accessLogs, emailTokens, expiredFinds, finds, securityEvents, sessions, webauthnChallenges, workspaceFinds } from './db/schema.js';

/** How long a find nobody saved is kept after ClientSearch first found it. */
export const UNSAVED_FIND_DAYS = 90;
/** How long the access and security logs are kept: the Marco Civil da Internet (art. 15) requires 6 months. */
export const LOG_MONTHS = 6;

const DAY_MS = 86_400_000;

/** The same time of day a number of calendar months earlier, in UTC, on the month's last day when it is shorter. */
export function monthsBefore(now: Date, months: number): Date {
  const target = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(now.getUTCDate(), lastDay));
  target.setUTCHours(now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds(), now.getUTCMilliseconds());
  return target;
}

export interface SweepCounts {
  sessions: number;
  emailTokens: number;
  webauthnChallenges: number;
  securityEvents: number;
  accessLogs: number;
  unsavedFinds: number;
  finds: number;
}

/**
 * Deletes what has outlived its purpose: expired sessions, sign-in links and passkey challenges, logs older than 6
 * months, and finds nobody saved 90 days after they were found. A saved find is never touched, and a deleted find's URL
 * hash is kept so the post is not found again. Safe to run again at any time: each step deletes only what is still due.
 */
export async function sweepRetention(db: Database, logger: Logger, now: Date): Promise<SweepCounts> {
  const logCutoff = monthsBefore(now, LOG_MONTHS);
  const findCutoff = new Date(now.getTime() - UNSAVED_FIND_DAYS * DAY_MS);
  logger.debug({ now, logCutoff, findCutoff }, 'Retention sweep starting');
  const count = async (rows: Promise<unknown[]>) => (await rows).length;
  const counts: SweepCounts = {
    sessions: await count(db.delete(sessions).where(lt(sessions.expiresAt, now)).returning({ id: sessions.id })),
    emailTokens: await count(db.delete(emailTokens).where(lt(emailTokens.expiresAt, now)).returning({ id: emailTokens.id })),
    webauthnChallenges: await count(db.delete(webauthnChallenges).where(lt(webauthnChallenges.expiresAt, now)).returning({ id: webauthnChallenges.sessionId })),
    securityEvents: await count(db.delete(securityEvents).where(lt(securityEvents.createdAt, logCutoff)).returning({ id: securityEvents.id })),
    accessLogs: await count(db.delete(accessLogs).where(lt(accessLogs.createdAt, logCutoff)).returning({ id: accessLogs.id })),
    unsavedFinds: await count(
      db
        .delete(workspaceFinds)
        .where(sql`${workspaceFinds.savedAt} is null and ${workspaceFinds.findId} in (select ${finds.id} from ${finds} where ${finds.firstSeenAt} < ${findCutoff})`)
        .returning({ findId: workspaceFinds.findId })
    ),
    finds: await expireFinds(db, findCutoff, now)
  };
  logger.info({ ...counts }, 'Retention sweep finished');
  return counts;
}

/** Deletes finds older than the cutoff that no workspace still holds, keeping each one's URL hash, and counts them. */
async function expireFinds(db: Database, cutoff: Date, now: Date): Promise<number> {
  const result = await db.execute<{ count: number }>(sql`
    with gone as (
      delete from ${finds}
      where ${finds.firstSeenAt} < ${cutoff}
        and not exists (select 1 from ${workspaceFinds} where ${workspaceFinds.findId} = ${finds.id})
      returning ${finds.urlHash}
    ), kept as (
      insert into ${expiredFinds} (url_hash, expired_at)
      select url_hash, ${now} from gone
      on conflict (url_hash) do nothing
    )
    select count(*)::int as count from gone`);
  return result.rows[0]!.count;
}

/** The scheduled command: connects as the app role, sweeps once and closes the connection. */
export async function runRetention(url: string, logger: Logger, now: Date): Promise<SweepCounts> {
  const { pool, db } = connect(url, logger, { applicationName: 'clientsearch-retention', max: 1 });
  return closingAfter(url, logger, () => sweepRetention(db, logger, now), () => pool.end());
}
