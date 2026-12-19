import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { securityEvents } from './db/schema.js';
import { limitForm, limitRequest, refusal, waitMessage } from './limits.js';
import { outcomeOf, startWebApp, testAddress, webEvent, type WebApp } from './testing/web.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

const limit = (max: number) => ({ name: `test_${Math.random().toString(36).slice(2)}`, max, windowMs: 60_000 });
const at = (ms: number) => new Date(Date.UTC(2026, 11, 19) + ms);
const auditFor = (ip: string) => app.connection.db.select().from(securityEvents).where(and(eq(securityEvents.ip, ip), eq(securityEvents.event, 'rate_limited')));

describe('refusal', () => {
  it('allows up to the limit, then refuses with the wait, sets Retry-After and audits only the first refusal', async () => {
    const policy = limit(2);
    const ip = testAddress();
    const event = await webEvent(app.connection, '/signin', { ip });
    expect(await refusal(event, [[policy, ip]], app.connection.db, at(0))).toBeUndefined();
    expect(await refusal(event, [[policy, ip]], app.connection.db, at(1_000))).toBeUndefined();
    expect(event.sentHeaders).toEqual({});
    expect(await refusal(event, [[policy, ip]], app.connection.db, at(20_500))).toBe(40);
    expect(event.sentHeaders).toEqual({ 'retry-after': '40' });
    expect(await refusal(event, [[policy, ip]], app.connection.db, at(30_000))).toBe(30);
    const rows = await auditFor(ip);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ succeeded: false, details: { limit: policy.name }, createdAt: at(20_500), userId: null });
  });

  it('stops at the first refusing check, so later checks are not counted', async () => {
    const tight = limit(1);
    const loose = limit(2);
    const ip = testAddress();
    const event = await webEvent(app.connection, '/signin', { ip });
    expect(await refusal(event, [[tight, 'a'], [loose, 'b']], app.connection.db, at(0))).toBeUndefined();
    expect(await refusal(event, [[tight, 'a'], [loose, 'b']], app.connection.db, at(0))).toBe(60);
    expect(await refusal(event, [[tight, 'a'], [loose, 'b']], app.connection.db, at(0))).toBe(60);
    expect(await refusal(event, [[loose, 'b']], app.connection.db, at(0))).toBeUndefined();
    expect(await refusal(event, [[loose, 'b']], app.connection.db, at(0))).toBe(60);
    expect((await auditFor(ip)).map(row => row.details)).toEqual([{ limit: tight.name }, { limit: loose.name }]);
  });

  it('counts each subject on its own', async () => {
    const policy = limit(1);
    const event = await webEvent(app.connection, '/signin');
    expect(await refusal(event, [[policy, 'one']], app.connection.db, at(0))).toBeUndefined();
    expect(await refusal(event, [[policy, 'two']], app.connection.db, at(0))).toBeUndefined();
    expect(await refusal(event, [[policy, 'one']], app.connection.db, at(0))).toBe(60);
  });
});

describe('waitMessage', () => {
  it('rounds the wait up to whole minutes', () => {
    expect(waitMessage(1)).toBe('Too many attempts. Try again in 1 minute.');
    expect(waitMessage(60)).toBe('Too many attempts. Try again in 1 minute.');
    expect(waitMessage(61)).toBe('Too many attempts. Try again in 2 minutes.');
    expect(waitMessage(900)).toBe('Too many attempts. Try again in 15 minutes.');
  });
});

describe('limitForm and limitRequest', () => {
  it('give nothing while allowed, then a 429 form failure that keeps the values, or a thrown 429', async () => {
    const policy = limit(1);
    const ip = testAddress();
    const event = await webEvent(app.connection, '/signin', { ip });
    expect(await limitForm(event, [[policy, ip]], { email: 'a@b.example' })).toBeUndefined();
    expect(await outcomeOf(() => limitForm(event, [[policy, ip]], { email: 'a@b.example' }))).toEqual({
      failure: { status: 429, data: { errors: { form: 'Too many attempts. Try again in 1 minute.' }, values: { email: 'a@b.example' } } }
    });
    const other = limit(1);
    await expect(limitRequest(event, [[other, ip]])).resolves.toBeUndefined();
    expect(await outcomeOf(() => limitRequest(event, [[other, ip]]))).toEqual({ error: { status: 429, message: 'Too many attempts. Try again in 1 minute.' } });
    expect(event.sentHeaders['retry-after']).toMatch(/^(59|60)$/);
  });
});
