import { and, inArray, lt, ne, sql, type SQL } from 'drizzle-orm';
import type { Logger } from 'pino';
import { closingAfter, connect, type Database, type Queryable } from './db/client.js';
import { single } from './db/rows.js';
import { accessLogs, actions, businesses, clientDays, clientTasks, communityPosts, declinedPosts, emailTokens, expiredFinds, finds, jobs, notificationBusinesses, notificationFinds, notifications, openings, rateLimits, securityEvents, sessions, telegramLinks, webauthnChallenges, websites, workerHeartbeats, workspaceBusinesses, workspaceFinds } from './db/schema.js';

/** How long a find nobody saved or marked done is kept after ClientSearch first found it. */
export const UNSAVED_FIND_DAYS = 90;
/** How long a rate-limit counter is kept after its window opened; the longest window is 15 minutes. */
export const RATE_LIMIT_DAYS = 1;
/** How long the access and security logs are kept: the Marco Civil da Internet (art. 15) requires 6 months. */
export const LOG_MONTHS = 6;
/** How long a finished job stays in the queue table, to look into what ran and what failed. */
export const FINISHED_JOB_DAYS = 30;
/** How long a business no workspace has is kept after it was last read. Map searches add one they know to a workspace's list only within half that time, so none goes just then. */
export const BUSINESS_DAYS = 60;
/** How long what a check found of a website, with its pictures, is kept after the check once it is of no business any more. */
export const WEBSITE_DAYS = 60;
/** How long the link of a post Claude could not score is kept: as far back as a run looks. */
export const DECLINED_POST_DAYS = 30;
/** How long a job opening nobody marked contacted is kept after a search last found it. */
export const OPENING_DAYS = 90;
/** How long the heartbeat of a worker that stopped beating is kept. */
export const HEARTBEAT_DAYS = 1;

const DAY_MS = 86_400_000;

/** How many rows a deletion returned. */
const rows = async (deleted: PromiseLike<unknown[]>) => (await deleted).length;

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
  telegramLinks: number;
  rateLimits: number;
  securityEvents: number;
  accessLogs: number;
  unsavedFinds: number;
  finds: number;
  ordinaryPosts: number;
  declinedPosts: number;
  notifications: number;
  clientDays: number;
  businesses: number;
  websites: number;
  openings: number;
  finishedJobs: number;
  workerHeartbeats: number;
}

/**
 * Deletes what has outlived its purpose: expired sessions, sign-in links, passkey challenges and links to a Telegram chat, rate-limit counters
 * over a day old, logs older than 6
 * months, finds nobody saved or marked done and ordinary posts nobody answered 90 days after they were found, links of posts Claude could not score after 30 days, records of alerts none of whose finds are left, days of clients that old with no task left, businesses no workspace has that were last read over 60 days ago, what was found that long ago of websites that are of no business any more, job openings not marked contacted that no search found for 90 days, jobs that finished over 30 days ago and heartbeats of
 * workers silent for a day. A find saved or marked done is never touched, and the URL hash of a deleted find or
 * ordinary post is kept so the post is not found again. Safe to run again at any time: each step deletes only what is still due.
 */
export async function sweepRetention(db: Database, logger: Logger, now: Date, signal?: AbortSignal): Promise<SweepCounts> {
  const logCutoff = monthsBefore(now, LOG_MONTHS);
  const findCutoff = new Date(now.getTime() - UNSAVED_FIND_DAYS * DAY_MS);
  logger.debug({ now, logCutoff, findCutoff }, 'Retention sweep starting');
  // Typed by SweepCounts, so a missing step does not compile; the steps run in the order written.
  const steps: Record<keyof SweepCounts, () => Promise<number>> = {
    sessions: () => rows(db.delete(sessions).where(lt(sessions.expiresAt, now)).returning({ id: sessions.id })),
    emailTokens: () => rows(db.delete(emailTokens).where(lt(emailTokens.expiresAt, now)).returning({ id: emailTokens.id })),
    webauthnChallenges: () => rows(db.delete(webauthnChallenges).where(lt(webauthnChallenges.expiresAt, now)).returning({ id: webauthnChallenges.sessionId })),
    telegramLinks: () => rows(db.delete(telegramLinks).where(lt(telegramLinks.expiresAt, now)).returning({ id: telegramLinks.id })),
    rateLimits: () => rows(db.delete(rateLimits).where(lt(rateLimits.windowStartedAt, new Date(now.getTime() - RATE_LIMIT_DAYS * DAY_MS))).returning({ key: rateLimits.key })),
    securityEvents: () => rows(db.delete(securityEvents).where(lt(securityEvents.createdAt, logCutoff)).returning({ id: securityEvents.id })),
    accessLogs: () => rows(db.delete(accessLogs).where(lt(accessLogs.createdAt, logCutoff)).returning({ id: accessLogs.id })),
    unsavedFinds: () => dropUnsaved(db, findCutoff),
    finds: () => expireFinds(db, findCutoff, now),
    ordinaryPosts: () => dropUnanswered(db, findCutoff, now),
    declinedPosts: () => rows(db.delete(declinedPosts).where(lt(declinedPosts.declinedAt, new Date(now.getTime() - DECLINED_POST_DAYS * DAY_MS))).returning({ urlHash: declinedPosts.urlHash })),
    // Each find, and each business, takes its record of the messages that told of it along, so one with none left tells of nothing.
    notifications: () =>
      rows(
        db
          .delete(notifications)
          .where(and(lt(notifications.createdAt, now), sql`not exists (select 1 from ${notificationFinds} where ${notificationFinds.notificationId} = ${notifications.id})`, sql`not exists (select 1 from ${notificationBusinesses} where ${notificationBusinesses.notificationId} = ${notifications.id})`))
          .returning({ id: notifications.id })
      ),
    clientDays: () =>
      rows(
        db
          .delete(clientDays)
          .where(and(lt(clientDays.day, findCutoff.toISOString().slice(0, 10)), sql`not exists (select 1 from ${clientTasks} where ${clientTasks.clientId} = ${clientDays.clientId} and ${clientTasks.day} = ${clientDays.day})`))
          .returning({ day: clientDays.day })
      ),
    businesses: () =>
      rows(
        db
          .delete(businesses)
          .where(and(lt(businesses.fetchedAt, new Date(now.getTime() - BUSINESS_DAYS * DAY_MS)), sql`not exists (select 1 from ${workspaceBusinesses} where ${workspaceBusinesses.businessId} = ${businesses.id})`))
          .returning({ id: businesses.id })
      ),
    // After the businesses, so the websites of those that just went can go too.
    websites: () =>
      rows(
        db
          .delete(websites)
          .where(and(lt(websites.checkedAt, new Date(now.getTime() - WEBSITE_DAYS * DAY_MS)), sql`not exists (select 1 from ${businesses} where ${businesses.homepage} = ${websites.homepage})`))
          .returning({ id: websites.id })
      ),
    openings: () => rows(db.delete(openings).where(and(ne(openings.status, 'contacted'), lt(openings.seenAt, new Date(now.getTime() - OPENING_DAYS * DAY_MS)))).returning({ id: openings.id })),
    finishedJobs: () =>
      rows(
        db
          .delete(jobs)
          .where(and(inArray(jobs.status, ['done', 'failed']), lt(jobs.finishedAt, new Date(now.getTime() - FINISHED_JOB_DAYS * DAY_MS))))
          .returning({ id: jobs.id })
      ),
    workerHeartbeats: () => rows(db.delete(workerHeartbeats).where(lt(workerHeartbeats.beatAt, new Date(now.getTime() - HEARTBEAT_DAYS * DAY_MS))).returning({ id: workerHeartbeats.workerId }))
  };
  // Each step commits on its own, so a failure names its step and leaves the earlier steps' deletions done.
  const counts: Partial<SweepCounts> = {};
  for (const step of Object.keys(steps) as (keyof SweepCounts)[]) {
    try {
      // Run as a job, the sweep stops between steps once its lease runs out; each step is bounded by the statement timeout.
      signal?.throwIfAborted();
      counts[step] = await steps[step]();
    } catch (err) {
      logger.error({ err, step }, 'Retention sweep step failed');
      throw err;
    }
    logger.debug({ step, deleted: counts[step] }, 'Retention sweep step done');
  }
  logger.info({ ...counts }, 'Retention sweep finished');
  return counts as SweepCounts;
}

/** Deletes each workspace's copy of a find older than the cutoff that it neither saved nor marked done, and counts them. */
function dropUnsaved(db: Database, cutoff: Date): Promise<number> {
  const due = sql`${workspaceFinds.savedAt} is null
    and not exists (select 1 from ${actions} where ${actions.workspaceId} = ${workspaceFinds.workspaceId} and ${actions.findId} = ${workspaceFinds.findId})
    and ${workspaceFinds.findId} in (select ${finds.id} from ${finds} where ${finds.firstSeenAt} < ${cutoff})`;
  return deleteStillDue(db, tx => tx.select({ findId: workspaceFinds.findId }).from(workspaceFinds).where(due).orderBy(workspaceFinds.workspaceId, workspaceFinds.findId).for('update'), tx => rows(tx.delete(workspaceFinds).where(due).returning({ findId: workspaceFinds.findId })));
}

/** Deletes the ordinary posts older than the cutoff that nobody marked done, keeping each one's URL hash, and counts them. */
function dropUnanswered(db: Database, cutoff: Date, now: Date): Promise<number> {
  const due = sql`${communityPosts.createdAt} < ${cutoff} and not exists (select 1 from ${actions} where ${actions.workspaceId} = ${communityPosts.workspaceId} and ${actions.postId} = ${communityPosts.id})`;
  return deleteStillDue(db, tx => tx.select({ id: communityPosts.id }).from(communityPosts).where(due).orderBy(communityPosts.id).for('update'), tx => expire(tx, sql`delete from ${communityPosts} where ${due} returning ${communityPosts.urlHash}`, now));
}

/** Locks the rows that are due, which waits for those being marked done right now, and deletes the ones that still are: only a second statement sees what the wait changed. Returns how many. */
function deleteStillDue(db: Database, lock: (tx: Queryable) => PromiseLike<unknown>, remove: (tx: Queryable) => Promise<number>): Promise<number> {
  return db.transaction(async tx => {
    await lock(tx);
    return remove(tx);
  });
}

/** Deletes finds older than the cutoff that no workspace still holds, keeping each one's URL hash, and counts them. */
const expireFinds = (db: Database, cutoff: Date, now: Date): Promise<number> =>
  expire(
    db,
    sql`delete from ${finds}
      where ${finds.firstSeenAt} < ${cutoff}
        and not exists (select 1 from ${workspaceFinds} where ${workspaceFinds.findId} = ${finds.id})
      returning ${finds.urlHash}`,
    now
  );

/** Runs a deletion that returns URL hashes and keeps these, so no search brings the same posts again. Returns how many it deleted. */
async function expire(db: Queryable, deletion: SQL, now: Date): Promise<number> {
  const result = await db.execute<{ count: number }>(sql`
    with gone as (${deletion}), kept as (
      insert into ${expiredFinds} (url_hash, expired_at)
      select url_hash, ${now} from gone
      on conflict (url_hash) do nothing
    )
    select count(*)::int as count from gone`);
  return single(result.rows).count;
}

/** The scheduled command: connects as the app role, sweeps once and closes the connection. */
export async function runRetention(url: string, logger: Logger, now: Date): Promise<SweepCounts> {
  const { pool, db } = connect(url, logger, { applicationName: 'clientsearch-retention', max: 1 });
  return closingAfter(url, logger, () => sweepRetention(db, logger, now), () => pool.end());
}
