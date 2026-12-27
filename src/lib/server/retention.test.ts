import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { eq, inArray } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { markDone, undoDone } from './actions.js';
import { createSession } from './auth/sessions.js';
import { hashToken, newToken } from './auth/tokens.js';
import { createUser } from './auth/users.js';
import type { Queryable } from './db/client.js';
import { single } from './db/rows.js';
import { accessLogs, actions, businesses, clientDays, clients, clientTasks, communities, communityPosts, declinedPosts, emailTokens, expiredFinds, findRatings, finds, findScores, jobs, jobSchedules, notificationBusinesses, notificationFinds, notifications, openings, rateLimits, searches, securityEvents, securityIncidents, sessions, telegramLinks, webauthnChallenges, websites, workerHeartbeats, workspaceFinds } from './db/schema.js';
import { keepFind } from './finds.js';
import { builtInSchedules, jobHandlers } from './jobs/kinds.js';
import { claimJob, type ClaimedJob } from './jobs/queue.js';
import { enqueueDueSchedules, saveSchedule } from './jobs/schedules.js';
import { uniqueEmail } from './testing/auth.js';
import { appConnection, unreachableUrl } from './testing/database.js';
import { newBusiness, newLead } from './testing/businesses.js';
import { NO_EMAILS } from './testing/alerts.js';
import { withOnlyOwnRows } from './testing/jobs.js';
import { newFind, newWorkspace, newWorkspaceFind, randomHash } from './testing/finds.js';
import { whileHeld } from './testing/locks.js';
import { captureLogs } from './testing/log-capture.js';
import { LIMITS } from './limits.js';
import { findLink } from './runner/plan.js';
import { CLAUDE_ENDPOINT } from './ai/claude.js';
import type { RunnerSettings } from './runner/runs.js';
import { SEARCH_ENDPOINTS } from './search/adapter.js';
import { SOURCE_ENDPOINTS } from './sources/source.js';
import { createLogger } from './log.js';
import { BUSINESS_DAYS, DECLINED_POST_DAYS, FINISHED_JOB_DAYS, HEARTBEAT_DAYS, LOG_MONTHS, monthsBefore, RATE_LIMIT_DAYS, runRetention, sweepRetention, UNSAVED_FIND_DAYS, WEBSITE_DAYS, OPENING_DAYS } from './retention.js';

// The retention job calls no provider, so the runner's settings are never read here.
const runner: RunnerSettings = { keys: { mode: 'hosted', appKeys: {}, sealKey: Buffer.alloc(32) }, endpoints: SEARCH_ENDPOINTS, sources: SOURCE_ENDPOINTS, claude: CLAUDE_ENDPOINT, camera: '' };
const { db, pool } = appConnection();
afterAll(() => pool.end());

/**
 * The sweep deletes everything due in the shared test database, so these tests run it on a clock in the year 2000 and
 * date their own rows before it: no other test file has rows that old, so none of theirs is ever due.
 */
const NOW = new Date('2000-01-01T12:00:00.000Z');
const DAY = 86_400_000;
const daysBefore = (days: number, ms = 0) => new Date(NOW.getTime() - days * DAY - ms);
const quiet = () => captureLogs().logger;

describe('monthsBefore', () => {
  it('goes back calendar months at the same time of day, onto the last day of a shorter month', () => {
    expect(monthsBefore(new Date('2026-03-15T10:20:30.400Z'), 6)).toEqual(new Date('2025-09-15T10:20:30.400Z'));
    expect(monthsBefore(new Date('2026-08-31T23:59:59.999Z'), 6)).toEqual(new Date('2026-02-28T23:59:59.999Z'));
    expect(monthsBefore(new Date('2028-08-31T00:00:00.000Z'), 6)).toEqual(new Date('2028-02-29T00:00:00.000Z'));
    expect(monthsBefore(new Date('2027-01-30T08:00:00.000Z'), 1)).toEqual(new Date('2026-12-30T08:00:00.000Z'));
    expect(monthsBefore(new Date('2027-03-31T08:00:00.000Z'), 1)).toEqual(new Date('2027-02-28T08:00:00.000Z'));
  });

  it('never lands after the time it started from, and never more than the months plus 3 days before it', async () => {
    await fc.assert(
      fc.asyncProperty(fc.date({ min: new Date('1990-01-01'), max: new Date('2100-01-01'), noInvalidDate: true }), fc.integer({ min: 1, max: 24 }), async (start, months) => {
        const back = monthsBefore(start, months);
        expect(back.getTime()).toBeLessThan(start.getTime());
        expect(back.getUTCHours() * 3_600_000 + back.getUTCMinutes() * 60_000 + back.getUTCSeconds() * 1000 + back.getUTCMilliseconds()).toBe(
          start.getUTCHours() * 3_600_000 + start.getUTCMinutes() * 60_000 + start.getUTCSeconds() * 1000 + start.getUTCMilliseconds()
        );
        const monthsApart = (start.getUTCFullYear() - back.getUTCFullYear()) * 12 + start.getUTCMonth() - back.getUTCMonth();
        expect(monthsApart).toBe(months);
      })
    );
  });
});

async function seedUser() {
  return createUser(db, quiet(), { email: uniqueEmail('retention'), passwordHash: null, verified: true }, daysBefore(400));
}

describe('sweepRetention', () => {
  it('deletes the links of posts Claude refused over 30 days ago', async () => {
    const { id: workspaceId } = await newWorkspace(db);
    const refused = [0, 1].map(ms => ({ workspaceId, urlHash: randomHash(), declinedAt: daysBefore(DECLINED_POST_DAYS, ms) }));
    await db.insert(declinedPosts).values(refused);
    expect(await sweepRetention(db, quiet(), NOW)).toMatchObject({ declinedPosts: 1 });
    expect(await db.select().from(declinedPosts).where(eq(declinedPosts.workspaceId, workspaceId))).toEqual([refused[0]]);
  });

  it('deletes expired sessions, links and challenges, logs over 6 months old and unsaved finds over 90 days old, and nothing else', async () => {
    const user = await seedUser();
    const expiredSession = await createSession(db, quiet(), user.id, 'second_factor', daysBefore(1));
    const liveSession = await createSession(db, quiet(), user.id, 'signed_in', daysBefore(1));
    const token = (expiresAt: Date) => ({ id: hashToken(newToken()), purpose: 'sign_in' as const, email: user.email, userId: user.id, expiresAt });
    const [expiredLink, liveLink] = [token(daysBefore(0, 1)), token(daysBefore(-1))];
    await db.insert(emailTokens).values([expiredLink, liveLink]);
    const chatLinks = [];
    for (const expiresAt of [daysBefore(0, 1), daysBefore(-1)]) chatLinks.push({ id: hashToken(newToken()), userId: (await seedUser()).id, expiresAt });
    await db.insert(telegramLinks).values(chatLinks);
    const challenge = await createSession(db, quiet(), user.id, 'signed_in', daysBefore(1));
    await db.insert(webauthnChallenges).values([
      { sessionId: challenge.session.id, purpose: 'register', challenge: 'old', expiresAt: daysBefore(0, 1) },
      { sessionId: liveSession.session.id, purpose: 'register', challenge: 'live', expiresAt: daysBefore(-1) }
    ]);
    const limit = (key: string, windowStartedAt: Date) => ({ key: `${key}-${user.id}`, windowStartedAt, hits: 3 });
    await db.insert(rateLimits).values([limit('stale', daysBefore(RATE_LIMIT_DAYS, 1)), limit('current', daysBefore(RATE_LIMIT_DAYS))]);
    const logCutoff = monthsBefore(NOW, LOG_MONTHS);
    const event = (createdAt: Date) => ({ event: 'sign_out', succeeded: true, userId: user.id, createdAt });
    const [oldEvent, cutoffEvent] = await db.insert(securityEvents).values([event(new Date(logCutoff.getTime() - 1)), event(logCutoff)]).returning();
    const access = (createdAt: Date) => ({ userId: user.id, ip: '203.0.113.7', method: 'GET', route: '/app', createdAt });
    const [oldAccess, cutoffAccess] = await db.insert(accessLogs).values([access(new Date(logCutoff.getTime() - 1)), access(logCutoff)]).returning();

    const [first, second] = [await newWorkspace(db), await newWorkspace(db)];
    const findCutoff = daysBefore(UNSAVED_FIND_DAYS);
    const savedSomewhere = await newFind(db, { firstSeenAt: daysBefore(UNSAVED_FIND_DAYS, 1) });
    const unsavedOnly = await newFind(db, { firstSeenAt: daysBefore(UNSAVED_FIND_DAYS + 30) });
    const heldByNobody = await newFind(db, { firstSeenAt: daysBefore(UNSAVED_FIND_DAYS + 1) });
    const atCutoff = await newFind(db, { firstSeenAt: findCutoff });
    const recent = await newFind(db, { firstSeenAt: daysBefore(10) });
    await db.insert(workspaceFinds).values([
      { workspaceId: first.id, findId: savedSomewhere.id, status: 'contacted' },
      { workspaceId: second.id, findId: savedSomewhere.id, savedAt: daysBefore(UNSAVED_FIND_DAYS + 5) },
      { workspaceId: first.id, findId: unsavedOnly.id, status: 'won' },
      { workspaceId: first.id, findId: atCutoff.id },
      { workspaceId: first.id, findId: recent.id }
    ]);
    const [rating] = await db.insert(searches).values({ workspaceId: first.id, name: 'Pools', offer: 'Pools', phrases: ['need a pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', pausedAt: NOW }).returning();
    const scoredFinds = [unsavedOnly.id, recent.id];
    await db.insert(findScores).values(scoredFinds.map(findId => ({ workspaceId: first.id, findId, type: 'request' as const, intent: 80, summary: 'Wants a pool.', scoredAt: daysBefore(100) })));
    await db.insert(findRatings).values(scoredFinds.map(findId => ({ searchId: rating!.id, workspaceId: first.id, findId, relevant: true, ratedAt: daysBefore(100) })));

    const told = (createdAt: Date) => ({ workspaceId: first.id, channel: 'email' as const, createdAt, attemptedAt: createdAt, sentAt: createdAt });
    const [allGone, someLeft, justMade] = await db.insert(notifications).values([told(daysBefore(100)), told(daysBefore(9)), told(NOW)]).returning();
    await db.insert(notificationFinds).values([
      { workspaceId: first.id, findId: unsavedOnly.id, channel: 'email', notificationId: allGone!.id },
      { workspaceId: first.id, findId: recent.id, channel: 'email', notificationId: someLeft!.id }
    ]);

    const kind = `retention-test-${user.id}`;
    const job = (status: 'queued' | 'done' | 'failed', finishedAt: Date | null) => ({ kind, payload: {}, status, runAt: daysBefore(FINISHED_JOB_DAYS + 40), maxAttempts: 1, finishedAt });
    const [oldDone, oldFailed, cutoffDone, neverFinished] = await db
      .insert(jobs)
      .values([job('done', daysBefore(FINISHED_JOB_DAYS, 1)), job('failed', daysBefore(FINISHED_JOB_DAYS + 5)), job('done', daysBefore(FINISHED_JOB_DAYS)), job('queued', null)])
      .returning();
    const beat = (workerId: string, beatAt: Date) => ({ workerId: `${workerId}-${user.id}`, startedAt: daysBefore(400), beatAt });
    await db.insert(workerHeartbeats).values([beat('silent', daysBefore(HEARTBEAT_DAYS, 1)), beat('recent', daysBefore(HEARTBEAT_DAYS))]);

    const logs = captureLogs();
    const counts = { sessions: 1, emailTokens: 1, webauthnChallenges: 1, telegramLinks: 1, rateLimits: 1, securityEvents: 1, accessLogs: 1, unsavedFinds: 2, finds: 2, ordinaryPosts: 0, declinedPosts: 0, notifications: 1, clientDays: 0, businesses: 0, websites: 0, openings: 0, finishedJobs: 2, workerHeartbeats: 1 };
    expect(await sweepRetention(db, logs.logger, NOW)).toEqual(counts);

    const ids = <T>(rows: { id: T }[]) => rows.map(row => row.id);
    expect(ids(await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, user.id))).sort()).toEqual([liveSession.session.id, challenge.session.id].sort());
    expect(ids(await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, expiredSession.session.id)))).toEqual([]);
    expect(ids(await db.select({ id: emailTokens.id }).from(emailTokens).where(inArray(emailTokens.id, [expiredLink.id, liveLink.id])))).toEqual([liveLink.id]);
    expect(await db.select().from(telegramLinks).where(inArray(telegramLinks.id, chatLinks.map(({ id }) => id)))).toEqual([chatLinks[1]]);
    expect(await db.select({ challenge: webauthnChallenges.challenge }).from(webauthnChallenges).where(inArray(webauthnChallenges.sessionId, [challenge.session.id, liveSession.session.id]))).toEqual([{ challenge: 'live' }]);
    expect(await db.select({ key: rateLimits.key }).from(rateLimits).where(inArray(rateLimits.key, [`stale-${user.id}`, `current-${user.id}`]))).toEqual([{ key: `current-${user.id}` }]);
    expect(ids(await db.select({ id: securityEvents.id }).from(securityEvents).where(inArray(securityEvents.id, [oldEvent!.id, cutoffEvent!.id])))).toEqual([cutoffEvent!.id]);
    expect(ids(await db.select({ id: accessLogs.id }).from(accessLogs).where(inArray(accessLogs.id, [oldAccess!.id, cutoffAccess!.id])))).toEqual([cutoffAccess!.id]);

    expect(new Set(ids(await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.kind, kind))))).toEqual(new Set([cutoffDone!.id, neverFinished!.id]));
    expect(ids(await db.select({ id: jobs.id }).from(jobs).where(inArray(jobs.id, [oldDone!.id, oldFailed!.id])))).toEqual([]);
    expect(await db.select({ workerId: workerHeartbeats.workerId }).from(workerHeartbeats).where(inArray(workerHeartbeats.workerId, [`silent-${user.id}`, `recent-${user.id}`]))).toEqual([{ workerId: `recent-${user.id}` }]);

    const held = await db.select({ workspaceId: workspaceFinds.workspaceId, findId: workspaceFinds.findId }).from(workspaceFinds).where(inArray(workspaceFinds.workspaceId, [first.id, second.id]));
    expect(new Set(held.map(row => `${row.workspaceId === first.id ? 'first' : 'second'}:${row.findId}`))).toEqual(new Set([`second:${savedSomewhere.id}`, `first:${atCutoff.id}`, `first:${recent.id}`]));
    // What Claude said of a find and how it was rated go with it.
    expect(await db.select({ findId: findScores.findId }).from(findScores).where(eq(findScores.workspaceId, first.id))).toEqual([{ findId: recent.id }]);
    expect(await db.select({ findId: findRatings.findId }).from(findRatings).where(eq(findRatings.workspaceId, first.id))).toEqual([{ findId: recent.id }]);
    // So does the record of an email that told of it, once it told of no other.
    expect(new Set(ids(await db.select({ id: notifications.id }).from(notifications).where(eq(notifications.workspaceId, first.id))))).toEqual(new Set([someLeft!.id, justMade!.id]));
    const all = [savedSomewhere, unsavedOnly, heldByNobody, atCutoff, recent];
    expect(new Set(ids(await db.select({ id: finds.id }).from(finds).where(inArray(finds.id, ids(all)))))).toEqual(new Set([savedSomewhere.id, atCutoff.id, recent.id]));
    const expired = await db.select().from(expiredFinds).where(inArray(expiredFinds.urlHash, all.map(find => find.urlHash)));
    expect(new Set(expired.map(row => row.urlHash))).toEqual(new Set([unsavedOnly.urlHash, heldByNobody.urlHash]));
    expect(expired.map(row => row.expiredAt)).toEqual([NOW, NOW]);

    expect(logs.lines().map(({ level, msg, step, deleted }) => ({ level, msg, step, deleted }))).toEqual([
      { level: 20, msg: 'Retention sweep starting', step: undefined, deleted: undefined },
      ...Object.entries(counts).map(([step, deleted]) => ({ level: 20, msg: 'Retention sweep step done', step, deleted })),
      { level: 30, msg: 'Retention sweep finished', step: undefined, deleted: undefined }
    ]);
    expect(logs.lines()[0]).toMatchObject({ now: NOW.toISOString(), logCutoff: logCutoff.toISOString(), findCutoff: findCutoff.toISOString() });
    expect(logs.lines().at(-1)).toMatchObject(counts);

    expect(await sweepRetention(db, quiet(), NOW)).toEqual({ sessions: 0, emailTokens: 0, webauthnChallenges: 0, telegramLinks: 0, rateLimits: 0, securityEvents: 0, accessLogs: 0, unsavedFinds: 0, finds: 0, ordinaryPosts: 0, declinedPosts: 0, notifications: 0, clientDays: 0, businesses: 0, websites: 0, openings: 0, finishedJobs: 0, workerHeartbeats: 0 });
  });

  it('deletes the job openings no search found for 90 days, but for those marked contacted', async () => {
    const { id: workspaceId } = await newWorkspace(db);
    const opening = (key: string, seenAt: Date, status: 'new' | 'hidden' | 'contacted') => ({ workspaceId, key, title: key, company: 'Bright Dental', url: 'https://jobs.example/1', hires: ['agency' as const], summary: 'A website.', seenAt, status });
    const old = daysBefore(OPENING_DAYS, 1);
    await db.insert(openings).values([opening('old', old, 'new'), opening('hidden', old, 'hidden'), opening('contacted', old, 'contacted'), opening('cutoff', daysBefore(OPENING_DAYS), 'new')]);
    expect(await sweepRetention(db, quiet(), NOW)).toMatchObject({ openings: 2 });
    expect((await db.select({ key: openings.key }).from(openings).where(eq(openings.workspaceId, workspaceId)).orderBy(openings.key)).map(({ key }) => key)).toEqual(['contacted', 'cutoff']);
  });

  it('keeps the record of an email of new listings until it tells of no business any more', async () => {
    const { id: workspaceId } = await newWorkspace(db);
    const { id: businessId } = await newLead(db, workspaceId, { fetchedAt: NOW });
    const createdAt = daysBefore(9);
    const { id: notificationId } = single(await db.insert(notifications).values({ workspaceId, channel: 'email', createdAt, attemptedAt: createdAt, sentAt: createdAt }).returning());
    await db.insert(notificationBusinesses).values({ workspaceId, businessId, channel: 'email', notificationId });
    const kept = () => db.select({ id: notifications.id }).from(notifications).where(eq(notifications.workspaceId, workspaceId));
    await sweepRetention(db, quiet(), NOW);
    expect(await kept()).toEqual([{ id: notificationId }]);
    await db.delete(notificationBusinesses).where(eq(notificationBusinesses.notificationId, notificationId));
    await sweepRetention(db, quiet(), NOW);
    expect(await kept()).toEqual([]);
  });

  it('keeps an old find in the workspace that marked it done, and in no other, until that is undone', async () => {
    const [marker, other] = [await newWorkspace(db), await newWorkspace(db)];
    const { id: findId } = await newFind(db, { firstSeenAt: daysBefore(UNSAVED_FIND_DAYS + 1) });
    await db.insert(workspaceFinds).values([marker, other].map(({ id: workspaceId }) => ({ workspaceId, findId })));
    await db.insert(actions).values({ workspaceId: marker.id, findId, type: 'bid', doneAt: daysBefore(100) });
    expect(await sweepRetention(db, quiet(), NOW)).toMatchObject({ unsavedFinds: 1, finds: 0 });
    expect(await db.select({ workspaceId: workspaceFinds.workspaceId }).from(workspaceFinds).where(eq(workspaceFinds.findId, findId))).toEqual([{ workspaceId: marker.id }]);
    expect(await undoDone(db, quiet(), { workspaceId: marker.id, findId })).toBe('undone');
    expect(await sweepRetention(db, quiet(), NOW)).toMatchObject({ unsavedFinds: 1, finds: 1 });
  });

  it('keeps a find that is being marked done while it runs', async () => {
    const sweeper = appConnection('clientsearch-retention-waiter');
    try {
      const { id: workspaceId } = await newWorkspace(db);
      const { id: findId } = await newWorkspaceFind(db, workspaceId, daysBefore(UNSAVED_FIND_DAYS + 1));
      const done = (tx: Queryable) => markDone({ db: tx, logger: quiet(), now: NOW }, { workspaceId, findId }, { type: 'comment', clientId: null, ownUrl: null });
      expect(await whileHeld(db, { first: done, waiter: 'clientsearch-retention-waiter', table: workspaceFinds, later: () => sweepRetention(sweeper.db, quiet(), NOW) })).toMatchObject({ unsavedFinds: 0, finds: 0 });
      expect(await db.select({ findId: actions.findId }).from(actions).where(eq(actions.workspaceId, workspaceId))).toEqual([{ findId }]);
    } finally {
      await sweeper.pool.end();
    }
  });

  it('deletes the ordinary posts nobody answered once they are as old as such finds, and keeps one being marked done while it runs', async () => {
    const sweeper = appConnection('clientsearch-retention-waiter');
    try {
      const { id: workspaceId } = await newWorkspace(db);
      const [community] = await db.insert(communities).values({ workspaceId, key: 'x.com', ratio: 5 }).returning({ id: communities.id });
      const hashOf = (name: string) => findLink(`https://x.com/${workspaceId}/status/${name}`).urlHash;
      const add = async (name: string, daysOld: number, seconds = 0) => {
        const [post] = await db.insert(communityPosts).values({ workspaceId, communityId: community!.id, url: `https://x.com/ana/status/${name}`, urlHash: hashOf(name), title: name, summary: 'Asks.', createdAt: daysBefore(daysOld, seconds) }).returning({ id: communityPosts.id });
        return post!.id;
      };
      await add('old', UNSAVED_FIND_DAYS + 1);
      await add('at the cutoff', UNSAVED_FIND_DAYS);
      const answered = await add('answered', UNSAVED_FIND_DAYS + 1);
      const done = (tx: Queryable) => markDone({ db: tx, logger: quiet(), now: NOW }, { workspaceId, postId: answered }, { type: 'comment', clientId: null, ownUrl: null });
      expect(await whileHeld(db, { first: done, waiter: 'clientsearch-retention-waiter', table: communityPosts, later: () => sweepRetention(sweeper.db, quiet(), NOW) })).toMatchObject({ ordinaryPosts: 1 });
      expect((await db.select({ title: communityPosts.title }).from(communityPosts).where(eq(communityPosts.workspaceId, workspaceId))).map(({ title }) => title).sort()).toEqual(['answered', 'at the cutoff']);
      // So a search that brings it once more, without a date, does not list it again.
      const hashes = ['old', 'at the cutoff', 'answered'].map(hashOf);
      expect(await db.select().from(expiredFinds).where(inArray(expiredFinds.urlHash, hashes))).toEqual([{ urlHash: hashOf('old'), expiredAt: NOW }]);
    } finally {
      await sweeper.pool.end();
    }
  });

  it('deletes a client’s day over 90 days old once none of its tasks is left', async () => {
    const { id: workspaceId } = await newWorkspace(db);
    const [client] = await db.insert(clients).values({ workspaceId, name: 'Acme', tasksPerDay: 2, hour: 9, timeZone: 'UTC', notify: false, email: false, nextAt: new Date('2460-01-01T00:00:00.000Z') }).returning();
    const [emptied, stillHeld, cutoffDay] = [UNSAVED_FIND_DAYS + 1, UNSAVED_FIND_DAYS + 2, UNSAVED_FIND_DAYS].map(days => daysBefore(days).toISOString().slice(0, 10)) as [string, string, string];
    await db.insert(clientDays).values([emptied, stillHeld, cutoffDay].map(day => ({ clientId: client!.id, day, wanted: 2, picked: 1 })));
    for (const [day, foundDaysAgo] of [[emptied, UNSAVED_FIND_DAYS + 1], [stillHeld, 10]] as const) {
      const { id: findId } = await newFind(db, { firstSeenAt: daysBefore(foundDaysAgo) });
      await db.insert(workspaceFinds).values({ workspaceId, findId });
      await db.insert(clientTasks).values({ workspaceId, findId, clientId: client!.id, day });
    }
    expect(await sweepRetention(db, quiet(), NOW)).toMatchObject({ unsavedFinds: 1, clientDays: 1 });
    expect((await db.select({ day: clientDays.day }).from(clientDays).where(eq(clientDays.clientId, client!.id))).map(({ day }) => day).sort()).toEqual([stillHeld, cutoffDay].sort());
  });

  it('deletes a business no workspace has once it was read over 60 days ago', async () => {
    const { id: workspaceId } = await newWorkspace(db);
    const [due, cutoff] = [daysBefore(BUSINESS_DAYS, 1), daysBefore(BUSINESS_DAYS)];
    const kept = [await newLead(db, workspaceId, { fetchedAt: due }), await newBusiness(db, { fetchedAt: cutoff })].map(({ id }) => id);
    const { id: gone } = await newBusiness(db, { fetchedAt: due });
    expect(await sweepRetention(db, quiet(), NOW)).toMatchObject({ businesses: 1 });
    expect((await db.select({ id: businesses.id }).from(businesses).where(inArray(businesses.id, [...kept, gone]))).map(({ id }) => id).toSorted()).toEqual(kept.toSorted());
  });

  it('deletes what was found of a website over 60 days ago once it is of no business any more', async () => {
    const [due, cutoff] = [daysBefore(WEBSITE_DAYS, 1), daysBefore(WEBSITE_DAYS)];
    const checked = async (checkedAt: Date) => (await db.insert(websites).values({ homepage: `https://${randomUUID()}.example.com/`, state: 'down', reasons: [], checkedAt }).returning())[0]!;
    const [ofOne, recent, ofNone, ofGone] = [await checked(due), await checked(cutoff), await checked(due), await checked(due)];
    await newBusiness(db, { website: `${ofOne.homepage}?a=1`, websiteKind: 'own' });
    // The business goes in the same sweep, and its website with it.
    await newBusiness(db, { website: ofGone.homepage, websiteKind: 'own', fetchedAt: daysBefore(BUSINESS_DAYS, 1) });
    expect(await sweepRetention(db, quiet(), NOW)).toMatchObject({ businesses: 1, websites: 2 });
    expect((await db.select({ id: websites.id }).from(websites).where(inArray(websites.id, [ofOne, recent, ofNone, ofGone].map(({ id }) => id)))).map(({ id }) => id).toSorted()).toEqual([ofOne.id, recent.id].toSorted());
  });

  it('stops between steps once the job running it is told to stop', async () => {
    const user = await seedUser();
    const expired = await createSession(db, quiet(), user.id, 'second_factor', daysBefore(1));
    const logs = captureLogs();
    await expect(sweepRetention(db, logs.logger, NOW, AbortSignal.abort(new Error('lease ran out')))).rejects.toThrow('lease ran out');
    expect(logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'Retention sweep step failed', step: 'sessions', err: { message: 'lease ran out' } });
    expect(await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, expired.session.id))).toHaveLength(1);
  });

  it('stops at the next step when told to stop part way, keeping what the earlier steps deleted', async () => {
    const user = await seedUser();
    const expired = await createSession(db, quiet(), user.id, 'second_factor', daysBefore(1));
    const link = { id: hashToken(newToken()), purpose: 'sign_in' as const, email: user.email, userId: user.id, expiresAt: daysBefore(0, 1) };
    await db.insert(emailTokens).values(link);
    // A real logger whose output tells the sweep's job to stop once the first step is done, as a lease running out would.
    const lease = new AbortController();
    const lines: Record<string, unknown>[] = [];
    const destination = new Writable({
      write(chunk, _encoding, done) {
        const line = JSON.parse(String(chunk)) as Record<string, unknown>;
        lines.push(line);
        if (line.msg === 'Retention sweep step done' && line.step === 'sessions') lease.abort(new Error('lease ran out'));
        done();
      }
    });
    await expect(sweepRetention(db, createLogger('worker', destination, { LOG_LEVEL: 'debug' }), NOW, lease.signal)).rejects.toThrow('lease ran out');
    expect(lines.at(-1)).toMatchObject({ level: 50, msg: 'Retention sweep step failed', step: 'emailTokens', err: { message: 'lease ran out' } });
    expect(await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, expired.session.id))).toEqual([]);
    expect(await db.select({ id: emailTokens.id }).from(emailTokens).where(eq(emailTokens.id, link.id))).toEqual([{ id: link.id }]);
  });

  it("runs once a day as the worker's own job, sweeping on the worker's clock", async () => {
    const user = await seedUser();
    const expired = await createSession(db, quiet(), user.id, 'second_factor', daysBefore(1));
    let job!: ClaimedJob;
    // The schedule is checked on its own, then the sweep runs outside that transaction, which holds the queue tables.
    await withOnlyOwnRows(db, [jobs, jobSchedules], async tx => {
      for (const schedule of builtInSchedules) await saveSchedule(tx, quiet(), schedule, NOW);
      expect(await enqueueDueSchedules(tx, quiet(), NOW)).toBe(14);
      expect((await tx.select({ kind: jobs.kind }).from(jobs).orderBy(jobs.kind)).map(row => row.kind)).toEqual(['alert-dispatch', 'client-reports', 'late-months', 'lost-map-looks', 'lost-map-searches', 'lost-post-searches', 'lost-replies', 'lost-website-checks', 'map-look-dispatch', 'open-checkouts', 'plan-credit-expiry', 'retention', 'search-dispatch', 'top-ups']);
      expect((await tx.select().from(jobSchedules).where(eq(jobSchedules.key, 'search-dispatch')))[0]).toMatchObject({ kind: 'search-dispatch', nextRunAt: new Date(NOW.getTime() + 60_000) });
      expect((await tx.select().from(jobSchedules).where(eq(jobSchedules.key, 'retention')))[0]).toMatchObject({ kind: 'retention', nextRunAt: new Date(NOW.getTime() + DAY) });
      job = (await claimJob(tx, quiet(), { workerId: 'retention-test', kinds: ['retention'], now: NOW, leaseMs: 60_000 }))!;
      expect(job).toMatchObject({ kind: 'retention', payload: {} });
      expect((await tx.select({ dedupeKey: jobs.dedupeKey }).from(jobs).where(eq(jobs.id, job.id)))[0]!.dedupeKey).toBe(`schedule:retention:${NOW.toISOString()}`);
    });
    const logs = captureLogs();
    await jobHandlers(db, runner, NO_EMAILS, null)[job.kind]!(job.payload, { job, logger: logs.logger, now: NOW, signal: new AbortController().signal });
    expect(await db.select().from(sessions).where(eq(sessions.id, expired.session.id))).toEqual([]);
    expect(logs.lines()[0]).toMatchObject({ msg: 'Retention sweep starting', now: NOW.toISOString() });
  });

  it('keeps a rate-limit counter for at least as long as the longest limit window', async () => {
    const longest = Math.max(...Object.values(LIMITS).map(limit => limit.windowMs));
    const key = `longest-${randomHash()}`;
    await db.insert(rateLimits).values({ key, windowStartedAt: new Date(NOW.getTime() - longest), hits: 1 });
    await sweepRetention(db, quiet(), NOW);
    expect(await db.select({ key: rateLimits.key }).from(rateLimits).where(eq(rateLimits.key, key))).toEqual([{ key }]);
    expect(RATE_LIMIT_DAYS * DAY).toBeGreaterThanOrEqual(longest);
  });

  it('keeps logs for exactly 6 calendar months and unsaved finds for exactly 90 days, on a fixed calendar', async () => {
    const user = await seedUser();
    const at = (iso: string) => new Date(iso);
    const [logDue, logKept] = await db
      .insert(securityEvents)
      .values([at('1999-07-01T11:59:59.999Z'), at('1999-07-01T12:00:00.000Z')].map(createdAt => ({ event: 'sign_out', succeeded: true, userId: user.id, createdAt })))
      .returning();
    const findDue = await newFind(db, { firstSeenAt: at('1999-10-03T11:59:59.999Z') });
    const findKept = await newFind(db, { firstSeenAt: at('1999-10-03T12:00:00.000Z') });
    await sweepRetention(db, quiet(), NOW);
    const events = await db.select({ id: securityEvents.id }).from(securityEvents).where(inArray(securityEvents.id, [logDue!.id, logKept!.id]));
    expect(events).toEqual([{ id: logKept!.id }]);
    expect(await db.select({ id: finds.id }).from(finds).where(inArray(finds.id, [findDue.id, findKept.id]))).toEqual([{ id: findKept.id }]);
  });

  it('never deletes the incident register or the hashes of expired finds, however old', async () => {
    const long = new Date('1990-01-01T00:00:00Z');
    const hash = randomHash();
    await db.insert(expiredFinds).values({ urlHash: hash, expiredAt: long });
    const [incident] = await db.insert(securityIncidents).values({ summary: 'Old', discoveredAt: long, dataAffected: 'Emails', risks: 'Low', measures: 'Closed', createdAt: long, updatedAt: long }).returning();
    await sweepRetention(db, quiet(), NOW);
    expect(await db.select({ urlHash: expiredFinds.urlHash }).from(expiredFinds).where(eq(expiredFinds.urlHash, hash))).toEqual([{ urlHash: hash }]);
    expect(await db.select({ id: securityIncidents.id }).from(securityIncidents).where(eq(securityIncidents.id, incident!.id))).toEqual([{ id: incident!.id }]);
  });

  it('keeps the first expiry time when a link to the same post expires again', async () => {
    const find = await newFind(db, { firstSeenAt: daysBefore(UNSAVED_FIND_DAYS + 1) });
    const firstExpiry = daysBefore(30);
    await db.insert(expiredFinds).values({ urlHash: find.urlHash, expiredAt: firstExpiry });
    expect(await sweepRetention(db, quiet(), NOW)).toMatchObject({ finds: 1 });
    expect(await db.select().from(expiredFinds).where(eq(expiredFinds.urlHash, find.urlHash))).toEqual([{ urlHash: find.urlHash, expiredAt: firstExpiry }]);
  });

  it('keeps a find its workspace saved until it is unsaved, and none for having been hidden', async () => {
    const { id: workspaceId } = await newWorkspace(db);
    const [kept, hidden] = [await newFind(db, { firstSeenAt: daysBefore(400) }), await newFind(db, { firstSeenAt: daysBefore(UNSAVED_FIND_DAYS + 1) })];
    await db.insert(workspaceFinds).values([{ workspaceId, findId: kept.id }, { workspaceId, findId: hidden.id, status: 'hidden', statusBeforeHidden: 'new' }]);
    const left = async () => {
      await sweepRetention(db, quiet(), NOW);
      return db.select({ findId: workspaceFinds.findId }).from(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspaceId));
    };
    await keepFind(db, quiet(), workspaceId, kept.id, true, NOW);
    expect(await left()).toEqual([{ findId: kept.id }]);
    await keepFind(db, quiet(), workspaceId, kept.id, false, NOW);
    expect(await left()).toEqual([]);
  });

  it('never deletes a saved find or its find, and deletes an unsaved one exactly when it is over 90 days old', async () => {
    // Per workspace: no row for the find, an unsaved row, or a saved one.
    const holding = fc.constantFrom('none', 'unsaved', 'saved');
    await fc.assert(
      fc.asyncProperty(fc.array(holding, { maxLength: 4 }), fc.integer({ min: 0, max: 200 }), async (layout, ageDays) => {
        const find = await newFind(db, { firstSeenAt: daysBefore(ageDays) });
        const rows = [];
        for (const held of layout) {
          const workspace = await newWorkspace(db);
          if (held !== 'none') rows.push({ workspaceId: workspace.id, findId: find.id, savedAt: held === 'saved' ? daysBefore(ageDays) : null });
        }
        if (rows.length > 0) await db.insert(workspaceFinds).values(rows);
        await sweepRetention(db, quiet(), NOW);
        const old = ageDays > UNSAVED_FIND_DAYS;
        const left = await db.select({ workspaceId: workspaceFinds.workspaceId }).from(workspaceFinds).where(eq(workspaceFinds.findId, find.id));
        const expected = rows.filter(row => row.savedAt !== null || !old).map(row => row.workspaceId);
        expect(new Set(left.map(row => row.workspaceId))).toEqual(new Set(expected));
        const stillStored = (await db.select({ id: finds.id }).from(finds).where(eq(finds.id, find.id))).length === 1;
        expect(stillStored).toBe(!old || expected.length > 0);
      }),
      { numRuns: 30 }
    );
  });

  it("stops the worker's sweep when the job's lease runs out", async () => {
    const logs = captureLogs();
    const job = { id: 'lease-test', kind: 'retention', payload: {}, attempt: 1, maxAttempts: 5, lockedBy: 'retention-test', lockedUntil: NOW };
    await expect(jobHandlers(db, runner, NO_EMAILS, null).retention!({}, { job, logger: logs.logger, now: NOW, signal: AbortSignal.abort(new Error('lease ran out')) })).rejects.toThrow('lease ran out');
  });
});

describe('runRetention', () => {
  it('sweeps on its own connection and closes it', async () => {
    const logs = captureLogs('retention');
    expect(await runRetention(inject('databaseUrl'), logs.logger, NOW)).toMatchObject({ sessions: expect.any(Number) as number });
    // Postgres drops a closed connection's backend a moment after the client hangs up.
    const open = async () => (await pool.query<{ count: number }>("select count(*)::int as count from pg_stat_activity where application_name = 'clientsearch-retention'")).rows;
    await expect.poll(open, { timeout: 2000 }).toEqual([{ count: 0 }]);
    expect(logs.lines().filter(line => (line.level as number) >= 30).map(line => line.msg)).toEqual(['Retention sweep finished']);
    expect(logs.lines().find(line => line.msg === 'Database connection opened')).toMatchObject({ applicationName: 'clientsearch-retention' });
  });

  it('fails loudly when the database cannot be reached, naming the step that failed', async () => {
    const logs = captureLogs('retention');
    await expect(runRetention(unreachableUrl(), logs.logger, NOW)).rejects.toMatchObject({ message: expect.stringMatching(/^Failed query: delete from "sessions"/) as string, cause: { code: 'ECONNREFUSED' } });
    expect(logs.lines().filter(line => (line.level as number) >= 40)).toMatchObject([{ level: 50, msg: 'Retention sweep step failed', step: 'sessions' }]);
  });
});
