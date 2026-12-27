import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rateLimits, securityEvents } from '#lib/server/db/schema.js';
import { linkIn } from '#lib/server/testing/mail-catcher.js';
import { hashPassword } from '#lib/server/auth/password.js';
import { createUser } from '#lib/server/auth/users.js';
import { LIMITS } from '#lib/server/limits.js';
import { hitLimit, limitKey, type Limit } from '#lib/server/rate-limit.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, testAddress, tokenFor, webEvent, type EventOptions, type Outcome, type WebApp } from '#lib/server/testing/web.js';
import { POST as clientErrors } from './api/client-errors/+server.js';
import { POST as passkeySignIn } from './api/passkeys/authentication/+server.js';
import { POST as passkeyOptions } from './api/passkeys/authentication/options/+server.js';
import { actions as findPage } from './app/finds/[id]/+page.server.js';
import { actions as newSearch } from './app/searches/new/+page.server.js';
import { actions as emailAlerts } from './email-alerts/+page.server.js';
import { actions as resetNew } from './reset-password/new/+page.server.js';
import { actions as reset } from './reset-password/+page.server.js';
import { actions as link } from './signin/link/+page.server.js';
import { actions as twoFactor } from './signin/two-factor/+page.server.js';
import { actions as signin } from './signin/+page.server.js';
import { actions as signup } from './signup/+page.server.js';
import { actions as verify } from './verify-email/+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

type Handler = (event: never) => unknown;

/** Uses up all but `left` of a limit for a subject, as earlier requests would have. */
async function spend(limit: Limit, subject: string, left: number) {
  const logger = captureLogs().logger;
  for (let hit = 0; hit < limit.max - left; hit += 1) await hitLimit(app.connection.db, logger, limit, subject, new Date());
}

/**
 * With one request left under the limit, the next request goes through, as `allowed` checks, and the one after it is
 * refused with 429, a Retry-After header and the wait in minutes.
 */
async function expectLimited(
  limit: Limit,
  subject: string,
  handler: Handler,
  path: string,
  options: () => Promise<EventOptions> | EventOptions,
  allowed: (outcome: Outcome) => void,
  refusal: (message: string) => Outcome
) {
  await spend(limit, subject, 1);
  const first = await webEvent(app.connection, path, await options());
  allowed(await outcomeOf(() => handler(first as never)));
  expect(first.sentHeaders).toEqual({});
  const refused = await webEvent(app.connection, path, await options());
  expect(await outcomeOf(() => handler(refused as never))).toEqual(refusal(`Too many attempts. Try again in ${Math.ceil(limit.windowMs / 60_000)} minutes.`));
  expect(Number(refused.sentHeaders['retry-after'])).toBeGreaterThan(limit.windowMs / 1000 - 5);
  expect(Number(refused.sentHeaders['retry-after'])).toBeLessThanOrEqual(limit.windowMs / 1000);
}

const formRefusal = (values: Record<string, string>) => (message: string) => ({ failure: { status: 429, data: { errors: { form: message }, values } } });
const errorRefusal = (message: string) => ({ error: { status: 429, message } });
const failedWith = (status: number, form: string) => (outcome: Outcome) => expect(outcome).toMatchObject({ failure: { status, data: { errors: { form } } } });
const sentTo = (email: () => string) => (outcome: Outcome) => expect(outcome).toEqual({ data: { sent: email() } });

describe('sign-in limits per address', () => {
  it('limits passwords', async () => {
    const ip = testAddress();
    const email = uniqueEmail();
    await expectLimited(LIMITS.signIn, ip, signin.password!, '/signin?/password', () => ({ method: 'POST', ip, form: { email, password: 'not the password' } }), failedWith(400, 'That email and password don’t match an account.'), formRefusal({ email }));
  });

  it('limits sign-in links, email confirmations and password resets', async () => {
    const cases: [Handler, string, Record<string, string>, string][] = [
      [link.default!, '/signin/link', { token: 'made-up' }, 'This sign-in link was already used or has expired. Request a new one.'],
      [verify.default!, '/verify-email', { token: 'made-up', password: 'any password' }, 'This confirmation link was already used or has expired. Sign in with your password to get a new one.'],
      [resetNew.default!, '/reset-password/new', { token: 'made-up', password: 'a long enough password' }, 'This reset link was already used or has expired. Request a new one.']
    ];
    for (const [handler, path, form, wrong] of cases) {
      const ip = testAddress();
      await expectLimited(LIMITS.signIn, ip, handler, path, () => ({ method: 'POST', ip, form }), failedWith(400, wrong), formRefusal({}));
    }
  });
});

describe('email limits', () => {
  const senders = [
    ['sign-in link', signin.link!, '/signin?/link', (email: string) => ({ email })],
    ['password reset', reset.default!, '/reset-password', (email: string) => ({ email })],
    ['sign-up', signup.default!, '/signup', (email: string) => ({ email, password: 'a long enough password' })]
  ] as const;

  it('limits the emails sent to one address, whoever asks', async () => {
    for (const [, handler, path, form] of senders) {
      const email = uniqueEmail();
      await expectLimited(LIMITS.emailsTo, email, handler, path, () => ({ method: 'POST', form: form(email) }), sentTo(() => email), formRefusal({ email }));
    }
  });

  it('limits the confirmation links a password sign-in resends, but not the sign-in of a confirmed account', async () => {
    const password = 'a long enough password';
    const unconfirmed = uniqueEmail();
    await createUser(app.connection.db, captureLogs().logger, { email: unconfirmed, passwordHash: await hashPassword(password), verified: false }, new Date());
    const resent = (outcome: Outcome) => expect(outcome).toEqual({ failure: { status: 403, data: { errors: { form: 'Confirm your email first. We sent you a new confirmation link.' }, values: { email: unconfirmed } } } });
    await expectLimited(LIMITS.emailsTo, unconfirmed, signin.password!, '/signin?/password', () => ({ method: 'POST', form: { email: unconfirmed, password } }), resent, formRefusal({ email: unconfirmed }));
    expect(app.catcher.messages().filter(mail => mail.to.includes(unconfirmed))).toHaveLength(1);
    const confirmed = uniqueEmail();
    await createUser(app.connection.db, captureLogs().logger, { email: confirmed, passwordHash: await hashPassword(password), verified: true }, new Date());
    await spend(LIMITS.emailsTo, confirmed, 0);
    expect(await outcomeOf(async () => signin.password!((await webEvent(app.connection, '/signin?/password', { method: 'POST', form: { email: confirmed, password } })) as never))).toEqual({ redirect: { status: 303, location: '/app' } });
  });

  it('limits the emails one address asks for, whatever the recipient', async () => {
    for (const [, handler, path, form] of senders) {
      const ip = testAddress();
      let email = '';
      await expectLimited(
        LIMITS.emailsFrom,
        ip,
        handler,
        path,
        () => {
          email = uniqueEmail();
          return { method: 'POST', ip, form: form(email) };
        },
        sentTo(() => email),
        message => formRefusal({ email })(message)
      );
    }
  });
});

describe('a refused request does nothing', () => {
  it('sends no email', async () => {
    const refused: string[] = [];
    for (const [handler, path, form] of [
      [signin.link!, '/signin?/link', (email: string) => ({ email })],
      [reset.default!, '/reset-password', (email: string) => ({ email })],
      [signup.default!, '/signup', (email: string) => ({ email, password: 'a long enough password' })]
    ] as const) {
      const email = uniqueEmail();
      refused.push(email);
      await spend(LIMITS.emailsTo, email, 0);
      expect(await outcomeOf(async () => handler((await webEvent(app.connection, path, { method: 'POST', form: form(email) })) as never))).toMatchObject({ failure: { status: 429 } });
    }
    // The mailer waits for the server to accept each message, so a sent one would be in the catcher already.
    expect(app.catcher.messages().filter(mail => refused.some(email => mail.to.includes(email)))).toEqual([]);
  });

  it('checks no password, so it brings no pause closer', async () => {
    const ip = testAddress();
    const email = uniqueEmail();
    await spend(LIMITS.signIn, ip, 0);
    expect(await outcomeOf(async () => signin.password!((await webEvent(app.connection, '/signin?/password', { method: 'POST', ip, form: { email, password: 'not the password' } })) as never))).toMatchObject({ failure: { status: 429 } });
    expect(await app.connection.db.select().from(securityEvents).where(and(eq(securityEvents.email, email), eq(securityEvents.event, 'sign_in_password')))).toEqual([]);
  });

  it('leaves an emailed link usable', async () => {
    const email = uniqueEmail();
    expect(await outcomeOf(async () => signin.link!((await webEvent(app.connection, '/signin?/link', { method: 'POST', form: { email } })) as never))).toEqual({ data: { sent: email } });
    const token = String(linkIn(await app.catcher.waitFor(email), '/signin/link').searchParams.get('token'));
    const ip = testAddress();
    await spend(LIMITS.signIn, ip, 0);
    expect(await outcomeOf(async () => link.default!((await webEvent(app.connection, '/signin/link', { method: 'POST', ip, form: { token } })) as never))).toMatchObject({ failure: { status: 429 } });
    expect(await outcomeOf(async () => link.default!((await webEvent(app.connection, '/signin/link', { method: 'POST', form: { token } })) as never))).toEqual({ redirect: { status: 303, location: '/app' } });
  });

  it('counts an email however it is typed', async () => {
    const email = uniqueEmail();
    await spend(LIMITS.emailsTo, email, 0);
    const typed = ` ${email.toUpperCase()} `;
    expect(await outcomeOf(async () => signin.link!((await webEvent(app.connection, '/signin?/link', { method: 'POST', form: { email: typed } })) as never))).toMatchObject({ failure: { status: 429 } });
  });
});

describe('second-factor limits per address', () => {
  const waiting = async () => tokenFor(app.connection, await createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date()), 'second_factor');

  it('limits authenticator and recovery codes', async () => {
    for (const [handler, path, code, wrong] of [
      [twoFactor.totp!, '/signin/two-factor?/totp', '000000', 'That code is wrong or was already used.'],
      [twoFactor.recovery!, '/signin/two-factor?/recovery', 'wrong-codes', 'That recovery code is wrong or was already used.']
    ] as const) {
      const ip = testAddress();
      const token = await waiting();
      await expectLimited(LIMITS.secondFactor, ip, handler, path, () => ({ method: 'POST', ip, token, form: { code } }), failedWith(400, wrong), formRefusal({}));
    }
  });

  it('limits passkey prompts and answers', async () => {
    const ip = testAddress();
    const token = await waiting();
    await expectLimited(LIMITS.secondFactor, ip, passkeyOptions, '/api/passkeys/authentication/options', () => ({ method: 'POST', ip, token }), outcome => expect((outcome as { data: Response }).data.status).toBe(200), errorRefusal);
    const other = testAddress();
    await expectLimited(LIMITS.secondFactor, other, passkeySignIn, '/api/passkeys/authentication', () => ({ method: 'POST', ip: other, token, json: { response: { id: 'x', rawId: 'x', type: 'public-key', response: { clientDataJSON: 'x', authenticatorData: 'x', signature: 'x' }, clientExtensionResults: {} }, next: null } }), outcome => expect((outcome as { data: Response }).data.status).toBe(400), errorRefusal);
  });
});

describe('second-factor limit per account', () => {
  it('limits answers for one account across addresses and sign-ins', async () => {
    const user = await createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
    const cases: [Handler, string, Record<string, string> | undefined, (outcome: Outcome) => void, (message: string) => Outcome][] = [
      [twoFactor.totp!, '/signin/two-factor?/totp', { code: '000000' }, failedWith(400, 'That code is wrong or was already used.'), formRefusal({})],
      [twoFactor.recovery!, '/signin/two-factor?/recovery', { code: 'wrong-codes' }, failedWith(400, 'That recovery code is wrong or was already used.'), formRefusal({})],
      [passkeyOptions, '/api/passkeys/authentication/options', undefined, outcome => expect((outcome as { data: Response }).data.status).toBe(200), errorRefusal]
    ];
    for (const [handler, path, form, allowed, refusal] of cases) {
      await app.connection.db.delete(rateLimits).where(eq(rateLimits.key, limitKey(LIMITS.secondFactorPerAccount, user.id)));
      await expectLimited(LIMITS.secondFactorPerAccount, user.id, handler, path, async () => ({ method: 'POST', token: await tokenFor(app.connection, user, 'second_factor'), form }), allowed, refusal);
    }
  });
});

describe('phrase draft limit', () => {
  it('limits the drafts one account asks for, whatever its address', async () => {
    const user = await createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
    const form = { name: '', language: 'en', sells: 'service', offer: 'Custom pools', audience: 'Homeowners', painPoints: 'no builder calls back', charges: 'job', minBudgets: '', phrases: '', exclusions: '', subreddits: '', lookBack: '7d', frequency: '1d', minScore: '70', emailFrequency: '', emailHour: '', emailWeekday: '', emailTimeZone: '', client: '', examples: '[]' };
    const failed = (status: number, draft: string) => ({ failure: { status, data: { errors: { draft }, values: { ...form, rotates: false, notify: false, sites: [], providers: [] } } } });
    // The app has no Claude key here, which a draft within the limit is told and one past it is not.
    await expectLimited(LIMITS.drafts, user.id, newSearch.draft!, '/app/searches/new?/draft', async () => ({ method: 'POST', token: await tokenFor(app.connection, user), form }), outcome => expect(outcome).toEqual(failed(409, 'Claude is not available yet.')), message => failed(429, message));
  });
});

describe('preview limit', () => {
  it('limits the previews one account asks for, whatever its address', async () => {
    const user = await createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
    const form = { name: 'Pools', language: 'en', sells: 'service', offer: 'Custom pools', audience: 'Homeowners', painPoints: 'no builder calls back', charges: 'job', minBudgets: '', phrases: 'need a pool', exclusions: '', subreddits: '', sites: 'reddit', providers: 'perplexity', lookBack: '7d', frequency: '1d', minScore: '70', emailFrequency: '', emailHour: '', emailWeekday: '', emailTimeZone: '', client: '', examples: '[]' };
    const failed = (status: number, preview: string) => ({ failure: { status, data: { errors: { preview }, values: { ...form, rotates: false, notify: false, sites: ['reddit'], providers: ['perplexity'] } } } });
    await expectLimited(LIMITS.previews, user.id, newSearch.preview!, '/app/searches/new?/preview', async () => ({ method: 'POST', token: await tokenFor(app.connection, user), form }), outcome => expect(outcome).toEqual(failed(409, 'Anthropic (Claude) is not available yet.')), message => failed(429, message));
  });
});

describe('reply idea limit', () => {
  it('limits the reply ideas one account asks for to 30 an hour, whatever its address', async () => {
    expect(LIMITS.replies).toMatchObject({ max: 30, windowMs: 3_600_000 });
    const user = await createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
    const failed = (status: number, form: string) => ({ failure: { status, data: { errors: { form }, values: {} } } });
    const asked = (event: { params: Record<string, string> }) => findPage.reply!(Object.assign(event, { params: { id: randomUUID() } }) as never);
    await expectLimited(LIMITS.replies, user.id, asked as Handler, '/app/finds/1?/reply', async () => ({ method: 'POST', token: await tokenFor(app.connection, user), form: {} }), outcome => expect(outcome).toEqual(failed(404, 'That find is not there any more.')), message => failed(429, message));
  });
});

describe('email alert link limit', () => {
  it('limits the clicks on links in emails of finds per address', async () => {
    const ip = testAddress();
    const token = randomUUID();
    await expectLimited(LIMITS.emailAlerts, ip, emailAlerts.stop!, '/email-alerts?/stop', () => ({ method: 'POST', ip, form: { token } }), failedWith(404, 'This link does not work. Open the newest email, or sign in and change your emails under Searches, Clients or New listings.'), formRefusal({}));
  });
});

describe('browser error report limit', () => {
  it('limits reports per address', async () => {
    const ip = testAddress();
    const report = { requestId: '3f1c2b9a-6d1e-4c3b-9a7f-2e8d4c6b1a90', kind: 'unknown', url: 'https://a.example/inbox', routeId: '/inbox', message: 'x', stack: 'x' };
    await spend(LIMITS.clientErrors, ip, 1);
    const allowed = await webEvent(app.connection, '/api/client-errors', { method: 'POST', ip, json: report });
    expect(await outcomeOf(() => clientErrors(allowed as never))).toMatchObject({ data: { status: 204 } });
    const refused = await webEvent(app.connection, '/api/client-errors', { method: 'POST', ip, json: report });
    expect(await outcomeOf(() => clientErrors(refused as never))).toEqual({ error: { status: 429, message: 'Too many attempts. Try again in 1 minute.' } });
    expect(Number(refused.sentHeaders['retry-after'])).toBeGreaterThan(55);
  });
});
