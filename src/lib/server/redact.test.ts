import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { createUser } from './auth/users.js';
import { isSecretKey, REDACTED, scrub } from './redact.js';
import { uniqueEmail } from './testing/auth.js';
import { appConnection } from './testing/database.js';
import { captureLogs } from './testing/log-capture.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const secretKeys = ['password', 'Password', 'apiKey', 'api_key', 'x-api-key', 'token', 'accessToken', 'authorization', 'Authorization', 'cookie', 'set-cookie', 'clientSecret', 'privateKey', 'credentials'];
const safeKeys = ['inputTokens', 'outputTokens', 'tokenCount', 'url', 'status', 'message', 'query', 'maxTokens'];

function nest(depth: number, key: string, value: unknown): unknown {
  let current: unknown = { [key]: value };
  for (let i = 0; i < depth; i += 1) current = i % 2 === 0 ? { level: current } : [current];
  return current;
}

describe('isSecretKey', () => {
  it('flags credential names and leaves counters and ordinary fields alone', () => {
    for (const key of secretKeys) expect(isSecretKey(key)).toBe(true);
    for (const key of safeKeys) expect(isSecretKey(key)).toBe(false);
  });
});

describe('scrub', () => {
  it('never lets a secret value through, at any depth up to the limit', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...secretKeys), fc.integer({ min: 0, max: 6 }), fc.string({ minLength: 8 }).map(s => `SECRET-${s}`), (key, depth, secret) => {
        expect(JSON.stringify(scrub(nest(depth, key, secret)))).not.toContain(secret);
      })
    );
  });

  it('keeps ordinary values unchanged', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...safeKeys), fc.integer({ min: 0, max: 6 }), fc.oneof(fc.integer(), fc.string().filter(s => !/(Bearer|Basic)\s/.test(s))), (key, depth, value) => {
        expect(scrub(nest(depth, key, value))).toEqual(nest(depth, key, value));
      })
    );
  });

  it('writes dates as ISO times at any depth, and says so when a date is invalid', async () => {
    await fc.assert(
      fc.property(fc.date({ noInvalidDate: true }), date => {
        expect(scrub({ at: date, nested: { list: [date] } })).toEqual({ at: date.toISOString(), nested: { list: [date.toISOString()] } });
      })
    );
    expect(scrub({ at: new Date(Number.NaN) })).toEqual({ at: 'Invalid Date' });
  });

  it('keeps the query of a failed database call but never its parameters, in the message, the stack or the fields', async () => {
    await fc.assert(
      fc.property(fc.array(fc.string({ minLength: 1 }).map(s => `PARAM-${s}`), { minLength: 1, maxLength: 4 }), params => {
        const query = 'insert into "access_logs" ("ip") values ($1)';
        const out = scrub(new DrizzleQueryError(query, params, new Error('connect ECONNREFUSED'))) as Record<string, unknown>;
        for (const param of params) expect(JSON.stringify(out)).not.toContain(param);
        expect(out).toMatchObject({ type: 'DrizzleQueryError', message: `Failed query: ${query}`, query, params: REDACTED, cause: { message: 'connect ECONNREFUSED' } });
        expect(out.stack).toMatch(new RegExp(`^Error: Failed query: insert into "access_logs" \\("ip"\\) values \\(\\$1\\)\\n {4}at `));
      })
    );
  });

  it('keeps only the code, constraint, table and column of a database error, never the row values in its message or detail', async () => {
    const email = uniqueEmail('redact');
    const account = { email, passwordHash: null, verified: false };
    await createUser(db, captureLogs().logger, account, new Date());
    const failure = await createUser(db, captureLogs().logger, account, new Date()).then(
      () => expect.unreachable('a second account for the same address was created'),
      (error: unknown) => error
    );
    const out = scrub(failure) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toContain(email);
    expect(out.cause).toEqual({ type: 'DatabaseError', code: '23505', severity: 'ERROR', constraint: 'users_email_unique', table: 'users', column: undefined });
  });

  it('serialises a failed database call whose stack was dropped', () => {
    const error = new DrizzleQueryError('select 1', ['PARAM-x'], new Error('down'));
    delete error.stack;
    expect(scrub(error)).toMatchObject({ message: 'Failed query: select 1', stack: undefined, params: REDACTED });
  });

  it('masks bearer and basic credentials inside strings', () => {
    expect(scrub('call failed with Bearer abc.def-123 and Basic dXNlcjpwYXNz')).toBe(`call failed with Bearer ${REDACTED} and Basic ${REDACTED}`);
  });

  it('serialises errors with type, message, stack, own fields and causes, and drops HTTP client transport details', () => {
    const cause = new TypeError('socket hang up');
    const error = Object.assign(new Error('provider failed', { cause }), {
      status: 502,
      config: { headers: { authorization: 'Bearer leaked' } },
      request: { path: '/x' },
      response: { data: 'body' }
    });
    const out = scrub(error) as Record<string, unknown>;
    expect(out.type).toBe('Error');
    expect(out.message).toBe('provider failed');
    expect(out.stack).toBe(error.stack);
    expect(out.status).toBe(502);
    expect(out.config).toBe(REDACTED);
    expect(out.request).toBe(REDACTED);
    expect(out.response).toBe(REDACTED);
    expect((out.cause as Record<string, unknown>).type).toBe('TypeError');
    expect((out.cause as Record<string, unknown>).message).toBe('socket hang up');
    expect(JSON.stringify(out)).not.toContain('leaked');
  });

  it('keeps transport-named fields on plain objects, since only errors carry client internals', () => {
    expect(scrub({ request: { path: '/a' }, response: 200 })).toEqual({ request: { path: '/a' }, response: 200 });
  });

  it('marks cycles and stops at the depth limit instead of recursing forever', () => {
    const loop: Record<string, unknown> = { name: 'loop' };
    loop.self = loop;
    expect(scrub(loop)).toEqual({ name: 'loop', self: '[circular]' });
    expect(JSON.stringify(scrub(nest(12, 'x', 1)))).toContain('[truncated]');
    expect(JSON.stringify(scrub(nest(7, 'x', 1)))).not.toContain('[truncated]');
  });

  it('keeps eight levels of nested objects and truncates the ninth', () => {
    const objects = (depth: number): unknown => (depth === 0 ? 1 : { x: objects(depth - 1) });
    expect(JSON.stringify(scrub(objects(8)))).not.toContain('[truncated]');
    expect(JSON.stringify(scrub(objects(9)))).toContain('[truncated]');
  });

  it('adds no cause to an error that has none', () => {
    expect(Object.keys(scrub(new Error('alone')) as object)).not.toContain('cause');
  });

  it('masks the password in any URL inside a string and keeps the rest', async () => {
    expect(scrub('connect postgres://app:s3cr%40t@db:5432/cs?sslmode=disable failed')).toBe('connect postgres://app:[redacted]@db:5432/cs?sslmode=disable failed');
    expect(scrub('postgresql://owner:pw@a/x and https://u:p@b.example/y')).toBe('postgresql://owner:[redacted]@a/x and https://u:[redacted]@b.example/y');
    expect(scrub('https://b.example/a:b@c')).toBe('https://b.example/a:b@c');
    expect(scrub('postgres://app@db/cs')).toBe('postgres://app@db/cs');
    expect(scrub('postgres://app:p@ss@word@db:5432/cs')).toBe('postgres://app:[redacted]@db:5432/cs');
    await fc.assert(
      fc.property(fc.string({ minLength: 1, unit: 'grapheme' }).filter(password => !/[\s/]/.test(password)), password => {
        expect(scrub(`postgres://app:${password}@db/cs`)).toBe('postgres://app:[redacted]@db/cs');
      })
    );
    await fc.assert(
      fc.property(fc.string({ minLength: 1, unit: 'grapheme' }), password => {
        const url = new URL('postgres://app@db/cs');
        url.password = encodeURIComponent(password);
        expect(String(scrub(`failed: ${url.href}`))).toBe('failed: postgres://app:[redacted]@db/cs');
      })
    );
  });

  it('passes primitives through', () => {
    expect(scrub(null)).toBeNull();
    expect(scrub(42)).toBe(42);
    expect(scrub(undefined)).toBeUndefined();
  });

  it('keeps every error inside an AggregateError, scrubbed like the rest', () => {
    const failed = new AggregateError([new Error('connect ECONNREFUSED ::1:5432'), new Error('refused postgres://app:hunter2hunter2@db/cs')], '');
    expect(scrub(failed)).toMatchObject({ errors: [{ message: 'connect ECONNREFUSED ::1:5432' }, { message: 'refused postgres://app:[redacted]@db/cs' }] });
  });
});
