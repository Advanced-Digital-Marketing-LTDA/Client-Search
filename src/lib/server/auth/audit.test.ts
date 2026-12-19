import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { securityEvents } from '../db/schema.js';
import { appConnection } from '../testing/database.js';
import { captureLogs } from '../testing/log-capture.js';
import { CONTEXT, uniqueEmail } from '../testing/auth.js';
import { recordEvent } from './audit.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

describe('recordEvent', () => {
  it('stores the entry with the caller and time, logging a success at debug and a failure at warn', async () => {
    const logs = captureLogs();
    const email = uniqueEmail();
    const at = new Date('2026-06-01T12:00:00Z');
    await recordEvent(db, logs.logger, CONTEXT, { event: 'sign_in_password', succeeded: true, email, details: { stage: 'signed_in' }, at });
    await recordEvent(db, logs.logger, CONTEXT, { event: 'sign_in_password', succeeded: false, email, details: { reason: 'wrong email or password' } });
    const rows = await db.select().from(securityEvents).where(eq(securityEvents.email, email)).orderBy(securityEvents.id);
    expect(rows).toMatchObject([
      { event: 'sign_in_password', succeeded: true, ip: CONTEXT.ip, userAgent: CONTEXT.userAgent, createdAt: at },
      { event: 'sign_in_password', succeeded: false, details: { reason: 'wrong email or password' } }
    ]);
    expect(rows[1]!.createdAt.getTime()).toBeGreaterThan(at.getTime());
    expect(logs.lines().map(({ level, msg, event, succeeded, details }) => ({ level, msg, event, succeeded, details }))).toEqual([
      { level: 20, msg: 'Security event recorded', event: 'sign_in_password', succeeded: true, details: { stage: 'signed_in' } },
      { level: 40, msg: 'Security event recorded', event: 'sign_in_password', succeeded: false, details: { reason: 'wrong email or password' } }
    ]);
    expect(logs.raw()).not.toContain(email);
  });
});
