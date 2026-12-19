import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser } from '#lib/server/auth/users.js';
import { LIMITS } from '#lib/server/limits.js';
import { hitLimit, type Limit } from '#lib/server/rate-limit.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, testAddress, tokenFor, webEvent, type EventOptions, type Outcome, type WebApp } from '#lib/server/testing/web.js';
import { POST as clientErrors } from './api/client-errors/+server.js';
import { POST as passkeySignIn } from './api/passkeys/authentication/+server.js';
import { POST as passkeyOptions } from './api/passkeys/authentication/options/+server.js';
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
 * With one request left under the limit, the next request goes through and the one after it is refused with 429, a
 * Retry-After header and the wait in minutes.
 */
async function expectLimited(limit: Limit, subject: string, handler: Handler, path: string, options: () => Promise<EventOptions> | EventOptions, refusal: (message: string) => Outcome) {
  await spend(limit, subject, 1);
  const allowed = await webEvent(app.connection, path, await options());
  const first = await outcomeOf(() => handler(allowed as never));
  expect(JSON.stringify(first)).not.toContain('429');
  expect(allowed.sentHeaders).toEqual({});
  const refused = await webEvent(app.connection, path, await options());
  expect(await outcomeOf(() => handler(refused as never))).toEqual(refusal(`Too many attempts. Try again in ${Math.ceil(limit.windowMs / 60_000)} minutes.`));
  expect(Number(refused.sentHeaders['retry-after'])).toBeGreaterThan(limit.windowMs / 1000 - 5);
  expect(Number(refused.sentHeaders['retry-after'])).toBeLessThanOrEqual(limit.windowMs / 1000);
}

const formRefusal = (values: Record<string, string>) => (message: string) => ({ failure: { status: 429, data: { errors: { form: message }, values } } });
const errorRefusal = (message: string) => ({ error: { status: 429, message } });

describe('sign-in limits per address', () => {
  it('limits passwords', async () => {
    const ip = testAddress();
    const email = uniqueEmail();
    await expectLimited(LIMITS.signIn, ip, signin.password!, '/signin?/password', () => ({ method: 'POST', ip, form: { email, password: 'not the password' } }), formRefusal({ email }));
  });

  it('limits sign-in links, email confirmations and password resets', async () => {
    const cases: [Handler, string, Record<string, string>][] = [
      [link.default!, '/signin/link', { token: 'made-up' }],
      [verify.default!, '/verify-email', { token: 'made-up' }],
      [resetNew.default!, '/reset-password/new', { token: 'made-up', password: 'a long enough password' }]
    ];
    for (const [handler, path, form] of cases) {
      const ip = testAddress();
      await expectLimited(LIMITS.signIn, ip, handler, path, () => ({ method: 'POST', ip, form }), formRefusal({}));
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
      await expectLimited(LIMITS.emailsTo, email, handler, path, () => ({ method: 'POST', form: form(email) }), formRefusal({ email }));
    }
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
        message => formRefusal({ email })(message)
      );
    }
  });
});

describe('second-factor limits per address', () => {
  const waiting = async () => tokenFor(app.connection, await createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date()), 'second_factor');

  it('limits authenticator and recovery codes', async () => {
    for (const [handler, path, code] of [
      [twoFactor.totp!, '/signin/two-factor?/totp', '000000'],
      [twoFactor.recovery!, '/signin/two-factor?/recovery', 'wrong-codes']
    ] as const) {
      const ip = testAddress();
      const token = await waiting();
      await expectLimited(LIMITS.secondFactor, ip, handler, path, () => ({ method: 'POST', ip, token, form: { code } }), formRefusal({}));
    }
  });

  it('limits passkey prompts and answers', async () => {
    const ip = testAddress();
    const token = await waiting();
    await expectLimited(LIMITS.secondFactor, ip, passkeyOptions, '/api/passkeys/authentication/options', () => ({ method: 'POST', ip, token }), errorRefusal);
    const other = testAddress();
    await expectLimited(LIMITS.secondFactor, other, passkeySignIn, '/api/passkeys/authentication', () => ({ method: 'POST', ip: other, token, json: { response: { id: 'x', rawId: 'x', type: 'public-key', response: { clientDataJSON: 'x', authenticatorData: 'x', signature: 'x' }, clientExtensionResults: {} }, next: null } }), errorRefusal);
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
