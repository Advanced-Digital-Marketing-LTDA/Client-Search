import * as fc from 'fast-check';
import { and, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { createUser } from './auth/users.js';
import { securityEvents, users } from './db/schema.js';
import { loadWebEnv } from './env.js';
import { acceptTerms, hasAcceptedCurrentTerms, LEGAL_VERSION, legalDetailsOf } from './legal.js';
import { CONTEXT, uniqueEmail } from './testing/auth.js';
import { appConnection } from './testing/database.js';
import { LEGAL_ENV } from './testing/legal-env.js';
import { captureLogs } from './testing/log-capture.js';

const connection = appConnection();
afterAll(() => connection.pool.end());
const { db } = connection;

const newUser = () => createUser(db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());

describe('legalDetailsOf', () => {
  it('names the controller, the encarregado and the processors from the environment', () => {
    const env = loadWebEnv({ ORIGIN: 'http://localhost:3000', SOURCE_COMMIT: 'local', DATABASE_URL: 'postgres://a:b@127.0.0.1:5432/c?sslmode=disable', SMTP_URL: 'smtp://127.0.0.1:2525', EMAIL_FROM: 'a@b.example', TOTP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'), ADMIN_EMAILS: 'a@b.example', ...LEGAL_ENV, LEGAL_NAME: ' Other LTDA ' });
    expect(legalDetailsOf(env)).toEqual({
      name: 'Other LTDA',
      id: LEGAL_ENV.LEGAL_ID,
      address: LEGAL_ENV.LEGAL_ADDRESS,
      privacyEmail: 'privacy@clientsearch.example',
      dpoName: LEGAL_ENV.LEGAL_DPO_NAME,
      hosting: LEGAL_ENV.LEGAL_HOSTING,
      emailProvider: LEGAL_ENV.LEGAL_EMAIL_PROVIDER
    });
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
    expect(LEGAL_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Date(`${LEGAL_VERSION}T00:00:00Z`).toISOString().slice(0, 10)).toBe(LEGAL_VERSION);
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
    await expect(acceptTerms(db, captureLogs().logger, { ip: '203.0.113.7\u0000', userAgent: null }, user.id, new Date())).rejects.toThrow();
    expect((await db.select().from(users).where(eq(users.id, user.id)))[0]).toMatchObject({ legalVersion: null, legalAcceptedAt: null });
  });

  it('is refused by the database when the version or the time is missing', async () => {
    const user = await newUser();
    await expect(db.update(users).set({ legalVersion: LEGAL_VERSION }).where(eq(users.id, user.id))).rejects.toMatchObject({ cause: { constraint: 'users_legal_acceptance_is_complete' } });
    await expect(db.update(users).set({ legalAcceptedAt: new Date() }).where(eq(users.id, user.id))).rejects.toMatchObject({ cause: { constraint: 'users_legal_acceptance_is_complete' } });
  });
});
