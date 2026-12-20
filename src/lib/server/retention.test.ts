import { eq, inArray } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { createSession } from './auth/sessions.js';
import { hashToken, newToken } from './auth/tokens.js';
import { createUser } from './auth/users.js';
import { accessLogs, emailTokens, expiredFinds, finds, jobs, jobSchedules, rateLimits, securityEvents, securityIncidents, sessions, webauthnChallenges, workerHeartbeats, workspaceFinds } from './db/schema.js';
import { builtInSchedules, jobHandlers } from './jobs/kinds.js';
import { claimJob, type ClaimedJob } from './jobs/queue.js';
import { enqueueDueSchedules, saveSchedule } from './jobs/schedules.js';
import { uniqueEmail } from './testing/auth.js';
import { appConnection, unreachableUrl } from './testing/database.js';
import { withOnlyOwnRows } from './testing/jobs.js';
import { newFind, newWorkspace, randomHash } from './testing/finds.js';
import { captureLogs } from './testing/log-capture.js';
import { LIMITS } from './limits.js';
import { FINISHED_JOB_DAYS, HEARTBEAT_DAYS, LOG_MONTHS, monthsBefore, RATE_LIMIT_DAYS, runRetention, sweepRetention, UNSAVED_FIND_DAYS } from './retention.js';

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
  it('deletes expired sessions, links and challenges, logs over 6 months old and unsaved finds over 90 days old, and nothing else', async () => {
    const user = await seedUser();
    const expiredSession = await createSession(db, quiet(), user.id, 'second_factor', daysBefore(1));
    const liveSession = await createSession(db, quiet(), user.id, 'signed_in', daysBefore(1));
    const token = (expiresAt: Date) => ({ id: hashToken(newToken()), purpose: 'sign_in' as const, email: user.email, userId: user.id, expiresAt });
    const [expiredLink, liveLink] = [token(daysBefore(0, 1)), token(daysBefore(-1))];
    await db.insert(emailTokens).values([expiredLink, liveLink]);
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

    const kind = `retention-test-${user.id}`;
    const job = (status: 'queued' | 'done' | 'failed', finishedAt: Date | null) => ({ kind, payload: {}, status, runAt: daysBefore(FINISHED_JOB_DAYS + 40), maxAttempts: 1, finishedAt });
    const [oldDone, oldFailed, cutoffDone, neverFinished] = await db
      .insert(jobs)
      .values([job('done', daysBefore(FINISHED_JOB_DAYS, 1)), job('failed', daysBefore(FINISHED_JOB_DAYS + 5)), job('done', daysBefore(FINISHED_JOB_DAYS)), job('queued', null)])
      .returning();
    const beat = (workerId: string, beatAt: Date) => ({ workerId: `${workerId}-${user.id}`, startedAt: daysBefore(400), beatAt });
    await db.insert(workerHeartbeats).values([beat('silent', daysBefore(HEARTBEAT_DAYS, 1)), beat('recent', daysBefore(HEARTBEAT_DAYS))]);

    const logs = captureLogs();
    const counts = { sessions: 1, emailTokens: 1, webauthnChallenges: 1, rateLimits: 1, securityEvents: 1, accessLogs: 1, unsavedFinds: 2, finds: 2, finishedJobs: 2, workerHeartbeats: 1 };
    expect(await sweepRetention(db, logs.logger, NOW)).toEqual(counts);

    const ids = <T>(rows: { id: T }[]) => rows.map(row => row.id);
    expect(ids(await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, user.id))).sort()).toEqual([liveSession.session.id, challenge.session.id].sort());
    expect(ids(await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, expiredSession.session.id)))).toEqual([]);
    expect(ids(await db.select({ id: emailTokens.id }).from(emailTokens).where(inArray(emailTokens.id, [expiredLink.id, liveLink.id])))).toEqual([liveLink.id]);
    expect(await db.select({ challenge: webauthnChallenges.challenge }).from(webauthnChallenges).where(inArray(webauthnChallenges.sessionId, [challenge.session.id, liveSession.session.id]))).toEqual([{ challenge: 'live' }]);
    expect(await db.select({ key: rateLimits.key }).from(rateLimits).where(inArray(rateLimits.key, [`stale-${user.id}`, `current-${user.id}`]))).toEqual([{ key: `current-${user.id}` }]);
    expect(ids(await db.select({ id: securityEvents.id }).from(securityEvents).where(inArray(securityEvents.id, [oldEvent!.id, cutoffEvent!.id])))).toEqual([cutoffEvent!.id]);
    expect(ids(await db.select({ id: accessLogs.id }).from(accessLogs).where(inArray(accessLogs.id, [oldAccess!.id, cutoffAccess!.id])))).toEqual([cutoffAccess!.id]);

    expect(new Set(ids(await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.kind, kind))))).toEqual(new Set([cutoffDone!.id, neverFinished!.id]));
    expect(ids(await db.select({ id: jobs.id }).from(jobs).where(inArray(jobs.id, [oldDone!.id, oldFailed!.id])))).toEqual([]);
    expect(await db.select({ workerId: workerHeartbeats.workerId }).from(workerHeartbeats).where(inArray(workerHeartbeats.workerId, [`silent-${user.id}`, `recent-${user.id}`]))).toEqual([{ workerId: `recent-${user.id}` }]);

    const held = await db.select({ workspaceId: workspaceFinds.workspaceId, findId: workspaceFinds.findId }).from(workspaceFinds).where(inArray(workspaceFinds.workspaceId, [first.id, second.id]));
    expect(new Set(held.map(row => `${row.workspaceId === first.id ? 'first' : 'second'}:${row.findId}`))).toEqual(new Set([`second:${savedSomewhere.id}`, `first:${atCutoff.id}`, `first:${recent.id}`]));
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

    expect(await sweepRetention(db, quiet(), NOW)).toEqual({ sessions: 0, emailTokens: 0, webauthnChallenges: 0, rateLimits: 0, securityEvents: 0, accessLogs: 0, unsavedFinds: 0, finds: 0, finishedJobs: 0, workerHeartbeats: 0 });
  });

  it('stops between steps once the job running it is told to stop', async () => {
    const user = await seedUser();
    const expired = await createSession(db, quiet(), user.id, 'second_factor', daysBefore(1));
    const logs = captureLogs();
    await expect(sweepRetention(db, logs.logger, NOW, AbortSignal.abort(new Error('lease ran out')))).rejects.toThrow('lease ran out');
    expect(logs.lines().at(-1)).toMatchObject({ level: 50, msg: 'Retention sweep step failed', step: 'sessions', err: { message: 'lease ran out' } });
    expect(await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, expired.session.id))).toHaveLength(1);
  });

  it("runs once a day as the worker's own job, sweeping on the worker's clock", async () => {
    const user = await seedUser();
    const expired = await createSession(db, quiet(), user.id, 'second_factor', daysBefore(1));
    let job!: ClaimedJob;
    // The schedule is checked on its own, then the sweep runs outside that transaction, which holds the queue tables.
    await withOnlyOwnRows(db, [jobs, jobSchedules], async tx => {
      for (const schedule of builtInSchedules) await saveSchedule(tx, quiet(), schedule, NOW);
      expect(await enqueueDueSchedules(tx, quiet(), NOW)).toBe(1);
      expect((await tx.select().from(jobSchedules).where(eq(jobSchedules.key, 'retention')))[0]).toMatchObject({ kind: 'retention', nextRunAt: new Date(NOW.getTime() + DAY) });
      job = (await claimJob(tx, quiet(), { workerId: 'retention-test', kinds: ['retention'], now: NOW, leaseMs: 60_000 }))!;
      expect(job).toMatchObject({ kind: 'retention', payload: {} });
    });
    const logs = captureLogs();
    await jobHandlers(db)[job.kind]!(job.payload, { job, logger: logs.logger, now: NOW, signal: new AbortController().signal });
    expect(await db.select().from(sessions).where(eq(sessions.id, expired.session.id))).toEqual([]);
    expect(logs.lines()[0]).toMatchObject({ msg: 'Retention sweep starting', now: NOW.toISOString() });
  });

  it("stops the worker's sweep when the job's lease runs out", async () => {
    const logs = captureLogs();
    const job = { id: 'lease-test', kind: 'retention', payload: {}, attempt: 1, maxAttempts: 5, lockedBy: 'retention-test', lockedUntil: NOW };
    await expect(jobHandlers(db).retention!({}, { job, logger: logs.logger, now: NOW, signal: AbortSignal.abort(new Error('lease ran out')) })).rejects.toThrow('lease ran out');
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
