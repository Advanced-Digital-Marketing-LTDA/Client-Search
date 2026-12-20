import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { workerHeartbeats } from '../db/schema.js';
import { appConnection } from '../testing/database.js';
import { withOnlyOwnRows } from '../testing/jobs.js';
import { captureLogs } from '../testing/log-capture.js';
import { HEARTBEAT_MS, HEARTBEAT_STALE_MS, recordHeartbeat, workerProblem } from './heartbeat.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const HOUR = 3_600_000;

describe('recordHeartbeat', () => {
  it('adds the worker once and moves its beat forward each time', async () => {
    const worker = { workerId: `heartbeat-${crypto.randomUUID()}`, startedAt: new Date('2011-05-01T10:00:00.000Z') };
    const logs = captureLogs();
    await recordHeartbeat(db, logs.logger, worker, worker.startedAt);
    await recordHeartbeat(db, logs.logger, worker, new Date('2011-05-01T10:00:15.000Z'));
    expect(await db.select().from(workerHeartbeats).where(eq(workerHeartbeats.workerId, worker.workerId))).toEqual([{ ...worker, beatAt: new Date('2011-05-01T10:00:15.000Z') }]);
    expect(logs.lines()).toMatchObject([
      { level: 10, msg: 'Heartbeat recorded', workerId: worker.workerId },
      { level: 10, msg: 'Heartbeat recorded', workerId: worker.workerId }
    ]);
  });
});

describe('workerProblem', () => {
  it('names a missing worker, accepts a beat up to four intervals old, and names how long the workers have been silent', async () => {
    expect(HEARTBEAT_STALE_MS).toBe(4 * HEARTBEAT_MS);
    await withOnlyOwnRows(db, [workerHeartbeats], async tx => {
      const beat = new Date('2012-01-01T00:00:00.000Z');
      expect(await workerProblem(tx, beat)).toBe('no worker has ever run');
      await recordHeartbeat(tx, captureLogs().logger, { workerId: 'old', startedAt: beat }, new Date(beat.getTime() - HOUR));
      await recordHeartbeat(tx, captureLogs().logger, { workerId: 'new', startedAt: beat }, beat);
      expect(await workerProblem(tx, beat)).toBeUndefined();
      expect(await workerProblem(tx, new Date(beat.getTime() + HEARTBEAT_STALE_MS))).toBeUndefined();
      expect(await workerProblem(tx, new Date(beat.getTime() + HEARTBEAT_STALE_MS + 1))).toBe('no worker heartbeat for 60 seconds');
      expect(await workerProblem(tx, new Date(beat.getTime() + 125_600))).toBe('no worker heartbeat for 126 seconds');
    });
  });
});
