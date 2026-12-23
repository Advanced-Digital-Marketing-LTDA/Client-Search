import * as fc from 'fast-check';
import { and, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { createUser } from './auth/users.js';
import { COMPANY } from './company.js';
import { securityEvents, users } from './db/schema.js';
import { acceptTerms, hasAcceptedCurrentTerms, LEGAL_VERSION, legalDetailsOf } from './legal.js';
import { CONTEXT, uniqueEmail } from './testing/auth.js';
import { appConnection } from './testing/database.js';
import { CHECKED_TEST_COMPANY, TEST_COMPANY } from './testing/company.js';
import { captureLogs } from './testing/log-capture.js';

const connection = appConnection();
afterAll(() => connection.pool.end());
const { db } = connection;

const newUser = () => createUser(db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());

describe('legalDetailsOf', () => {
  const LINES = ['name', 'id', 'address', 'dpoName', 'hosting', 'emailProvider'] as const;
  const refused = (field: string, message: string) => new RegExp(`^Invalid company details in src/lib/server/company\\.ts: ${field}: ${message}`);

  it('keeps each detail trimmed, the privacy email lower-cased, and nothing missing once all are filled in', () => {
    expect(legalDetailsOf(TEST_COMPANY)).toEqual({ details: CHECKED_TEST_COMPANY, missing: [] });
  });

  it('lists every detail still not filled in, in the order the file gives them', () => {
    const empty = { name: null, id: null, address: null, privacyEmail: null, dpoName: null, hosting: null, emailProvider: null };
    expect(legalDetailsOf(empty)).toEqual({ details: empty, missing: ['name', 'id', 'address', 'privacyEmail', 'dpoName', 'hosting', 'emailProvider'] });
    expect(legalDetailsOf({ ...TEST_COMPANY, address: null })).toMatchObject({ missing: ['address'] });
  });

  it('accepts any one line of plain text up to 200 characters, trimmed', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...LINES), fc.string({ minLength: 1, maxLength: 200 }).filter(value => value.trim() !== '' && !/[\r\n<>]/.test(value)), (field, value) => {
        expect(legalDetailsOf({ ...TEST_COMPANY, [field]: ` ${value} ` }).details[field]).toBe(value.trim());
      })
    );
  });

  it('refuses a detail that is blank, more than one line, longer than 200 characters or holds markup, naming it', () => {
    for (const field of LINES) {
      for (const value of ['', '   ', 'A\nB', 'A\rB', '<b>A</b>', 'x'.repeat(201)]) expect(() => legalDetailsOf({ ...TEST_COMPANY, [field]: value })).toThrow(refused(field, 'must be one line of plain text, up to 200 characters, without < or >'));
      expect(legalDetailsOf({ ...TEST_COMPANY, [field]: 'x'.repeat(200) }).details[field]).toBe('x'.repeat(200));
    }
  });

  it('counts the 200-character limit in characters, not in UTF-16 code units', async () => {
    const emoji = '\u{1F3CA}';
    expect(legalDetailsOf({ ...TEST_COMPANY, name: emoji.repeat(200) }).details.name).toBe(emoji.repeat(200));
    expect(() => legalDetailsOf({ ...TEST_COMPANY, name: emoji.repeat(201) })).toThrow(refused('name', 'must be one line of plain text, up to 200 characters, without < or >'));
    await fc.assert(
      fc.property(fc.string({ unit: 'binary', minLength: 1, maxLength: 200 }).filter(value => value.trim() !== '' && !/[\r\n<>]/.test(value)), value => {
        expect(legalDetailsOf({ ...TEST_COMPANY, name: value }).details.name).toBe(value.trim());
      })
    );
  });

  it('accepts the company details file as it is in the repo', () => {
    expect(() => legalDetailsOf(COMPANY)).not.toThrow();
  });

  it('refuses a privacy email that is not an address, and names every bad detail in one error', () => {
    for (const value of ['', 'nope', 'a@b', 'Name <a@b.example>']) expect(() => legalDetailsOf({ ...TEST_COMPANY, privacyEmail: value })).toThrow(refused('privacyEmail', 'must be an email address'));
    expect(() => legalDetailsOf({ ...TEST_COMPANY, name: '', privacyEmail: 'nope' })).toThrow(/: name: .+; privacyEmail: must be an email address$/);
  });
});

describe('hasAcceptedCurrentTerms', () => {
  it('is true only for the current version', async () => {
    expect(hasAcceptedCurrentTerms({ legalVersion: LEGAL_VERSION })).toBe(true);
    expect(hasAcceptedCurrentTerms({ legalVersion: null })).toBe(false);
    await fc.assert(
      fc.property(
        fc.string().filter(value => value !== LEGAL_VERSION),
        version => {
          expect(hasAcceptedCurrentTerms({ legalVersion: version })).toBe(false);
        }
      )
    );
  });

  it('dates the version, so a change is easy to see', () => {
    // A second change on the same day adds a suffix, such as 2026-12-20.2.
    expect(LEGAL_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}(?:\.(?:[2-9]|[1-9]\d))?$/);
    const date = LEGAL_VERSION.slice(0, 10);
    expect(new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10)).toBe(date);
  });
});

describe('acceptTerms', () => {
  it('records the version and time on the user and keeps each acceptance in the audit log', async () => {
    const user = await newUser();
    expect(user).toMatchObject({ legalVersion: null, legalAcceptedAt: null });
    const logs = captureLogs();
    const first = new Date('2026-12-20T12:00:00Z');
    await acceptTerms(db, logs.logger, CONTEXT, user.id, first);
    const second = new Date('2026-12-21T12:00:00Z');
    await acceptTerms(db, logs.logger, CONTEXT, user.id, second);
    const [row] = await db.select().from(users).where(eq(users.id, user.id));
    expect(row).toMatchObject({ legalVersion: LEGAL_VERSION, legalAcceptedAt: second });
    const events = await db
      .select()
      .from(securityEvents)
      .where(and(eq(securityEvents.userId, user.id), eq(securityEvents.event, 'terms_accepted')))
      .orderBy(securityEvents.id);
    expect(events).toMatchObject([
      { succeeded: true, ip: CONTEXT.ip, userAgent: CONTEXT.userAgent, details: { version: LEGAL_VERSION }, createdAt: first },
      { succeeded: true, details: { version: LEGAL_VERSION }, createdAt: second }
    ]);
    expect(logs.lines().filter(line => line.msg === 'Terms accepted')).toMatchObject([
      { level: 20, userId: user.id, version: LEGAL_VERSION },
      { level: 20, userId: user.id, version: LEGAL_VERSION }
    ]);
  });

  it('fails loudly for a user that does not exist, and records nothing', async () => {
    const missing = '00000000-0000-4000-8000-000000000000';
    await expect(acceptTerms(db, captureLogs().logger, CONTEXT, missing, new Date())).rejects.toThrow(`Terms accepted for a user that does not exist: ${missing}`);
    expect(await db.select().from(securityEvents).where(and(eq(securityEvents.event, 'terms_accepted'), eq(securityEvents.userId, missing)))).toEqual([]);
  });

  it('saves nothing on the user when the audit entry cannot be written', async () => {
    const user = await newUser();
    // Postgres refuses a NUL character in text, so the audit insert fails after the user row was updated.
    await expect(acceptTerms(db, captureLogs().logger, { ip: '203.0.113.7\u0000', userAgent: null }, user.id, new Date())).rejects.toMatchObject({ query: expect.stringMatching(/^insert into "security_events"/), cause: { code: '22021' } });
    expect((await db.select().from(users).where(eq(users.id, user.id)))[0]).toMatchObject({ legalVersion: null, legalAcceptedAt: null });
  });

  it('is refused by the database when the version or the time is missing', async () => {
    const user = await newUser();
    await expect(db.update(users).set({ legalVersion: LEGAL_VERSION }).where(eq(users.id, user.id))).rejects.toMatchObject({ cause: { constraint: 'users_legal_acceptance_is_complete' } });
    await expect(db.update(users).set({ legalAcceptedAt: new Date() }).where(eq(users.id, user.id))).rejects.toMatchObject({ cause: { constraint: 'users_legal_acceptance_is_complete' } });
  });
});
