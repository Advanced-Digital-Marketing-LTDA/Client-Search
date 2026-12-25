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

const secretKeys = ['password', 'Password', 'apiKey', 'api_key', 'x-api-key', 'token', 'accessToken', 'authorization', 'Authorization', 'cookie', 'set-cookie', 'clientSecret', 'privateKey', 'private-key', 'credentials', 'secretKey', 'secret_key', 'SECRET-KEY', 'secretAccessKey', 'PROVIDER_KEY_ENCRYPTION_KEY'];
const safeKeys = ['inputTokens', 'outputTokens', 'tokenCount', 'url', 'status', 'message', 'query', 'maxTokens', 'lookupKey', 'publicKey', 'key'];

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

  it('masks the value given to a secret name inside a string, and keeps the rest', async () => {
    expect(scrub('login failed: host=db password=hunter2 user=app')).toBe(`login failed: host=db password=${REDACTED} user=app`);
    expect(scrub(`PGPASSWORD = "two words" and client_secret='a b' next`)).toBe(`PGPASSWORD = ${REDACTED} and client_secret=${REDACTED} next`);
    expect(scrub('cut off at password="hunter2')).toBe(`cut off at password=${REDACTED}`);
    expect(scrub('GET /signin/link?token=abc&next=%2Fapp failed')).toBe(`GET /signin/link?token=${REDACTED}&next=%2Fapp failed`);
    expect(scrub('maxTokens=5 key=a status=500')).toBe('maxTokens=5 key=a status=500');
    expect(scrub('password=token=abc next')).toBe(`password=${REDACTED} next`);
    expect(scrub('token=&next=/app')).toBe('token=&next=/app');
    expect(scrub('PUSH_PRIVATE_KEY: must be 32 bytes')).toBe('PUSH_PRIVATE_KEY: must be 32 bytes');
    // One that starts with a quote, escaped or not, runs to the closing one instead.
    const unquoted = fc.stringMatching(/^[^\s&"'][^\s&]{0,40}$/).filter(secret => !secret.startsWith('\\"'));
    await fc.assert(
      fc.property(fc.constantFrom(...secretKeys), unquoted, (key, secret) => {
        expect(scrub(`a ${key}=${secret} z`)).toBe(`a ${key}=${REDACTED} z`);
      })
    );
  });

  it('masks a secret named inside another value, in quotes or in JSON', () => {
    expect(scrub('url=https://a.example/verify?token=abc123 failed')).toBe(`url=https://a.example/verify?token=${REDACTED} failed`);
    expect(scrub('dsn="host=db password=hunter2"')).toBe(`dsn="host=db password=${REDACTED}`);
    expect(scrub('password="a\\"b c" next')).toBe(`password=${REDACTED} next`);
    expect(scrub('password=\\"a b\\" next')).toBe(`password=${REDACTED} next`);
    expect(scrub('cut off at password=\\"a b')).toBe(`cut off at password=${REDACTED}`);
    expect(scrub('answered 400 {"password": "a b","status":400}')).toBe(`answered 400 {"password": ${REDACTED},"status":400}`);
    expect(scrub('{\\"token\\":\\"a b\\",\\"id\\":1}')).toBe(`{\\"token\\":${REDACTED},\\"id\\":1}`);
  });

  it('masks every part of a quoted secret, whatever it holds and even when the text is cut off inside it', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...secretKeys), fc.string({ unit: 'binary' }), fc.nat(), (key, secret, cut) => {
        const json = JSON.stringify({ [key]: secret });
        expect(scrub(json)).toBe(`{"${key}":${REDACTED}}`);
        const start = json.indexOf(':') + 2;
        expect(scrub(json.slice(0, start + (cut % (json.length - 1 - start))))).toBe(`{"${key}":${REDACTED}`);
      })
    );
  });

  it('masks a secret in escaped quotes up to the closing one, or all of the rest when the text is cut off before it', async () => {
    const inside = fc.string({ unit: 'binary' }).filter(secret => !secret.includes('\\"'));
    await fc.assert(
      fc.property(fc.constantFrom(...secretKeys), inside, (key, secret) => {
        expect(scrub(`a ${key}=\\"${secret}\\" z`)).toBe(`a ${key}=${REDACTED} z`);
        expect(scrub(`a ${key}=\\"${secret}`)).toBe(`a ${key}=${REDACTED}`);
      })
    );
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
    const cause = new Error('inner');
    cause.cause = new Error('outer', { cause });
    expect(scrub(cause)).toMatchObject({ message: 'inner', cause: { message: 'outer', cause: '[circular]' } });
    expect(JSON.stringify(scrub(nest(12, 'x', 1)))).toContain('[truncated]');
    expect(JSON.stringify(scrub(nest(7, 'x', 1)))).not.toContain('[truncated]');
  });

  it('writes a value out each time it is logged, since only a value inside itself is a cycle', async () => {
    await fc.assert(
      fc.property(fc.dictionary(fc.constantFrom(...safeKeys), fc.integer()), fc.integer({ min: 2, max: 5 }), (shared, times) => {
        const list = Array.from({ length: times }, () => shared);
        expect(scrub({ list, again: { shared } })).toEqual({ list: list.map(() => ({ ...shared })), again: { shared: { ...shared } } });
      })
    );
  });

  it('stops after 10,000 objects, so that objects which all link to each other cannot fill the log', () => {
    const list = Array.from({ length: 10_001 }, () => ({ x: 1 }));
    const out = scrub(list) as unknown[];
    expect(out[9_998]).toEqual({ x: 1 });
    expect(out.slice(9_999)).toEqual(['[truncated]', '[truncated]']);
    const linked: Record<string, unknown>[] = Array.from({ length: 12 }, () => ({}));
    for (const each of linked) linked.forEach((other, at) => (each[`to${at}`] = other));
    expect(JSON.stringify(scrub(linked)).length).toBeLessThan(5_000_000);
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
    const failed = new AggregateError([new Error('connect ECONNREFUSED ::1:5432'), new Error(`refused postgres://app:${crypto.randomUUID()}@db/cs`)], '');
    expect(scrub(failed)).toMatchObject({ errors: [{ message: 'connect ECONNREFUSED ::1:5432' }, { message: `refused postgres://app:${REDACTED}@db/cs` }] });
  });
});
