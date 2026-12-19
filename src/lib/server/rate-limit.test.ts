import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { rateLimits } from './db/schema.js';
import { hitLimit, limitKey, type Limit } from './rate-limit.js';
import { appConnection } from './testing/database.js';
import { captureLogs } from './testing/log-capture.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const MINUTE = 60_000;
const limit = (max = 3, windowMs = MINUTE): Limit => ({ name: `test_${randomUUID()}`, max, windowMs });

describe('hitLimit', () => {
  it('allows the first max hits in a window, refuses the rest until it ends, then starts again', async () => {
    const rule = limit(3);
    const start = new Date('2026-07-01T10:00:00Z');
    const at = (ms: number) => new Date(start.getTime() + ms);
    const logs = captureLogs();
    expect(await hitLimit(db, logs.logger, rule, 'a', at(0))).toEqual({ allowed: true });
    expect(await hitLimit(db, logs.logger, rule, 'a', at(1000))).toEqual({ allowed: true });
    expect(await hitLimit(db, logs.logger, rule, 'a', at(2000))).toEqual({ allowed: true });
    expect(await hitLimit(db, logs.logger, rule, 'a', at(20_500))).toEqual({ allowed: false, retryAfterSeconds: 40, firstRefusal: true });
    expect(await hitLimit(db, logs.logger, rule, 'a', at(MINUTE - 1))).toEqual({ allowed: false, retryAfterSeconds: 1, firstRefusal: false });
    expect(await hitLimit(db, logs.logger, rule, 'a', at(MINUTE))).toEqual({ allowed: true });
    expect(logs.lines().map(({ level, msg, limit: name, hits, retryAfterSeconds }) => ({ level, msg, name, hits, retryAfterSeconds }))).toEqual([
      { level: 20, msg: 'Rate limit counted', name: rule.name, hits: 1, retryAfterSeconds: undefined },
      { level: 20, msg: 'Rate limit counted', name: rule.name, hits: 2, retryAfterSeconds: undefined },
      { level: 20, msg: 'Rate limit counted', name: rule.name, hits: 3, retryAfterSeconds: undefined },
      { level: 40, msg: 'Rate limit reached', name: rule.name, hits: 4, retryAfterSeconds: 40 },
      { level: 40, msg: 'Rate limit reached', name: rule.name, hits: 5, retryAfterSeconds: 1 },
      { level: 20, msg: 'Rate limit counted', name: rule.name, hits: 1, retryAfterSeconds: undefined }
    ]);
  });

  it('counts each caller and each limit on its own', async () => {
    const rule = limit(1);
    const other = limit(1);
    const now = new Date();
    expect((await hitLimit(db, captureLogs().logger, rule, 'a', now)).allowed).toBe(true);
    expect((await hitLimit(db, captureLogs().logger, rule, 'b', now)).allowed).toBe(true);
    expect((await hitLimit(db, captureLogs().logger, other, 'a', now)).allowed).toBe(true);
    expect((await hitLimit(db, captureLogs().logger, rule, 'a', now)).allowed).toBe(false);
  });

  it('counts hits that arrive together exactly, so a burst gets no extra tries', async () => {
    const rule = limit(5);
    const now = new Date();
    const results = await Promise.all(Array.from({ length: 12 }, () => hitLimit(db, captureLogs().logger, rule, 'burst', now)));
    expect(results.filter(result => result.allowed)).toHaveLength(5);
    expect(results.filter(result => !result.allowed && result.firstRefusal)).toHaveLength(1);
  });

  it('stores only a hash of the limit and caller', async () => {
    const rule = limit(2);
    const email = `person-${randomUUID()}@clientsearch.example`;
    await hitLimit(db, captureLogs().logger, rule, email, new Date());
    const [row] = await db.select().from(rateLimits).where(eq(rateLimits.key, limitKey(rule, email)));
    expect(row?.key).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(email);
    expect(limitKey(rule, email)).not.toBe(limitKey({ ...rule, name: `${rule.name}x` }, email));
  });

  it('matches a fixed window that opens at the first hit after the last one closed, whatever the timing', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.array(fc.integer({ min: 0, max: 5 * MINUTE }), { minLength: 1, maxLength: 25 }), async (max, offsets) => {
        const rule = limit(max);
        const start = Date.parse('2026-08-01T00:00:00Z');
        let opened: number | undefined;
        let hits = 0;
        for (const offset of [...offsets].sort((a, b) => a - b)) {
          if (opened === undefined || offset >= opened + MINUTE) [opened, hits] = [offset, 0];
          hits += 1;
          const result = await hitLimit(db, captureLogs().logger, rule, 'p', new Date(start + offset));
          expect(result.allowed).toBe(hits <= max);
          if (!result.allowed) expect(result.retryAfterSeconds).toBe(Math.ceil((opened + MINUTE - offset) / 1000));
        }
      }),
      { numRuns: 25 }
    );
  });
});
