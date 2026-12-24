import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { securityEvents, sessions, users } from '#lib/server/db/schema.js';
import { startTotp, uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { checkTotp } from '#lib/server/auth/totp-credentials.js';
import { hotp, totpStep } from '#lib/server/auth/totp.js';
import { linkIn } from '#lib/server/testing/mail-catcher.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions as resetNew, load as resetNewLoad } from '../reset-password/new/+page.server.js';
import { actions as reset } from '../reset-password/+page.server.js';
import { actions as signout, load as signoutLoad } from '../signout/+page.server.js';
import { actions as signup, load as signupLoad } from '../signup/+page.server.js';
import { actions as verify, load as verifyLoad } from '../verify-email/+page.server.js';
import { actions as link, load as linkLoad } from './link/+page.server.js';
import { actions as signin, load as signinLoad } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

const PASSWORD = 'a long enough password';
const run = (action: (event: never) => unknown, event: unknown) => outcomeOf(() => action(event as never));
const userBy = (email: string) => app.connection.db.query.users.findFirst({ where: eq(users.email, email) });

async function signUpAndConfirm(email = uniqueEmail()) {
  expect(await run(signup.default!, await webEvent(app.connection, '/signup', { method: 'POST', form: { email, password: PASSWORD } }))).toEqual({ data: { sent: email } });
  const token = String(linkIn(await app.catcher.waitFor(email), '/verify-email').searchParams.get('token'));
  expect(await run(verify.default!, await webEvent(app.connection, '/verify-email', { method: 'POST', form: { token, password: PASSWORD } }))).toEqual({ data: { confirmed: true } });
  return email;
}

describe('sign up', () => {
  it('lower-cases the email, creates the account and says to check email', async () => {
    const email = uniqueEmail('Mixed');
    expect(await run(signup.default!, await webEvent(app.connection, '/signup', { method: 'POST', form: { email: ` ${email.toUpperCase()} `, password: PASSWORD } }))).toEqual({ data: { sent: email.toLowerCase() } });
    expect((await userBy(email.toLowerCase()))?.emailVerifiedAt).toBeNull();
  });

  it('refuses a bad email or a short password, never echoing the password', async () => {
    const outcome = await run(signup.default!, await webEvent(app.connection, '/signup', { method: 'POST', form: { email: 'not an email', password: 'short' } }));
    expect(outcome).toEqual({ failure: { status: 400, data: { errors: { email: 'Enter a valid email address', password: 'Use at least 12 characters' }, values: { email: 'not an email' } } } });
  });

  it('sends a signed-in visitor to the app', async () => {
    const email = await signUpAndConfirm();
    const token = await tokenFor(app.connection, (await userBy(email))!);
    expect(await outcomeOf(async () => signupLoad((await webEvent(app.connection, '/signup', { token })) as never))).toEqual({ redirect: { status: 303, location: '/app' } });
  });

  it('shows the form to a signed-out visitor and to one still waiting for a second factor', async () => {
    const user = (await userBy(await signUpAndConfirm()))!;
    expect(await outcomeOf(async () => signupLoad((await webEvent(app.connection, '/signup')) as never))).toEqual({ data: undefined });
    expect(await outcomeOf(async () => signupLoad((await webEvent(app.connection, '/signup', { token: await tokenFor(app.connection, user, 'second_factor') })) as never))).toEqual({ data: undefined });
  });
});

describe('verify email', () => {
  it('shows the token from the link without using it, and refuses a missing or used token', async () => {
    expect(await outcomeOf(async () => verifyLoad((await webEvent(app.connection, '/verify-email?token=abc')) as never))).toEqual({ data: { token: 'abc' } });
    expect(await outcomeOf(async () => verifyLoad((await webEvent(app.connection, '/verify-email')) as never))).toEqual({ data: { token: '' } });
    expect(await run(verify.default!, await webEvent(app.connection, '/verify-email', { method: 'POST', form: { token: '', password: PASSWORD } }))).toMatchObject({ failure: { status: 400, data: { errors: { token: 'This link has no token. Sign in to get a new one.' } } } });
    expect(await run(verify.default!, await webEvent(app.connection, '/verify-email', { method: 'POST', form: { token: 'used-or-made-up', password: PASSWORD } }))).toMatchObject({
      failure: { status: 400, data: { errors: { form: 'This confirmation link was already used or has expired. Sign in with your password to get a new one.' } } }
    });
  });

  it('needs the sign-up password, never echoes it, and leaves the account unconfirmed when it is wrong', async () => {
    const email = uniqueEmail();
    await run(signup.default!, await webEvent(app.connection, '/signup', { method: 'POST', form: { email, password: PASSWORD } }));
    const token = String(linkIn(await app.catcher.waitFor(email), '/verify-email').searchParams.get('token'));
    expect(await run(verify.default!, await webEvent(app.connection, '/verify-email', { method: 'POST', form: { token } }))).toEqual({
      failure: { status: 400, data: { errors: { password: 'Enter the password you chose when you signed up.' }, values: { token } } }
    });
    expect(await run(verify.default!, await webEvent(app.connection, '/verify-email', { method: 'POST', form: { token, password: 'not the sign-up password' } }))).toEqual({
      failure: { status: 400, data: { errors: { password: 'That is not the password this account was created with. If you did not create it, ignore the email, or sign in with an email link instead.' }, values: {} } }
    });
    expect((await userBy(email))?.emailVerifiedAt).toBeNull();
    expect(await run(verify.default!, await webEvent(app.connection, '/verify-email', { method: 'POST', form: { token, password: PASSWORD } }))).toEqual({ data: { confirmed: true } });
  });
});

describe('sign in with a password', () => {
  it('sets an HTTP-only, same-site session cookie and goes to the requested page', async () => {
    const email = await signUpAndConfirm();
    const event = await webEvent(app.connection, '/signin?/password&next=%2Fsettings%2Fsecurity', { method: 'POST', form: { email, password: PASSWORD } });
    expect(await run(signin.password!, event)).toEqual({ redirect: { status: 303, location: '/settings/security' } });
    const cookie = event.cookies.sets.get('session');
    expect(cookie?.options).toMatchObject({ path: '/', httpOnly: true, sameSite: 'lax', secure: true, expires: expect.any(Date) });
    const row = await app.connection.db.query.sessions.findFirst({ where: eq(sessions.userId, (await userBy(email))!.id) });
    expect(row?.stage).toBe('signed_in');
    expect(row?.id).not.toBe(cookie?.value);
  });

  it('sends a user with an authenticator app to the second-factor step, keeping next', async () => {
    const email = await signUpAndConfirm();
    const user = (await userBy(email))!;
    const key = await startTotp(app.connection.db, captureLogs().logger, Buffer.alloc(32, 5), user.id);
    expect(await checkTotp(app.connection.db, captureLogs().logger, Buffer.alloc(32, 5), user.id, hotp(key, totpStep(new Date())), new Date(), false)).toBe(true);
    const event = await webEvent(app.connection, '/signin?/password&next=%2Fsettings%2Fsecurity', { method: 'POST', form: { email, password: PASSWORD } });
    expect(await run(signin.password!, event)).toEqual({ redirect: { status: 303, location: '/signin/two-factor?next=%2Fsettings%2Fsecurity' } });
    const row = await app.connection.db.query.sessions.findFirst({ where: eq(sessions.userId, user.id) });
    expect(row?.stage).toBe('second_factor');
    expect(event.cookies.sets.get('session')?.options?.expires).toEqual(row?.expiresAt);
  });

  it('ignores a next that leaves the site', async () => {
    const email = await signUpAndConfirm();
    for (const next of ['https://evil.example/', '//evil.example/', '/\\evil.example']) {
      const event = await webEvent(app.connection, `/signin?/password&${new URLSearchParams({ next })}`, { method: 'POST', form: { email, password: PASSWORD } });
      expect(await run(signin.password!, event)).toEqual({ redirect: { status: 303, location: '/app' } });
    }
  });

  it('answers a wrong password, an unconfirmed email and a pause with distinct messages and keeps only the email', async () => {
    const email = await signUpAndConfirm();
    expect(await run(signin.password!, await webEvent(app.connection, '/signin?/password', { method: 'POST', form: { email, password: 'wrong password here' } }))).toEqual({
      failure: { status: 400, data: { errors: { form: 'That email and password don’t match an account.' }, values: { email } } }
    });
    const unconfirmed = uniqueEmail();
    await run(signup.default!, await webEvent(app.connection, '/signup', { method: 'POST', form: { email: unconfirmed, password: PASSWORD } }));
    expect(await run(signin.password!, await webEvent(app.connection, '/signin?/password', { method: 'POST', form: { email: unconfirmed, password: PASSWORD } }))).toMatchObject({ failure: { status: 403, data: { errors: { form: 'Confirm your email first. We sent you a new confirmation link.' } } } });
    for (let i = 0; i < 10; i += 1) await run(signin.password!, await webEvent(app.connection, '/signin?/password', { method: 'POST', form: { email, password: `wrong ${i} password` } }));
    expect(await run(signin.password!, await webEvent(app.connection, '/signin?/password', { method: 'POST', form: { email, password: PASSWORD } }))).toMatchObject({ failure: { status: 429, data: { errors: { form: 'Too many wrong passwords. Wait 15 minutes, or sign in with an email link below.' } } } });
  });

  it('refuses an empty form, records the caller in the audit log, and sends a signed-in visitor on', async () => {
    expect(await run(signin.password!, await webEvent(app.connection, '/signin?/password', { method: 'POST', form: {} }))).toEqual({
      failure: { status: 400, data: { errors: { email: 'Enter a valid email address', password: 'Enter your password' }, values: { email: '' } } }
    });
    const email = uniqueEmail();
    await run(signin.password!, await webEvent(app.connection, '/signin?/password', { method: 'POST', form: { email, password: PASSWORD }, ip: '198.51.100.4' }));
    expect(await app.connection.db.query.securityEvents.findFirst({ where: eq(securityEvents.email, email) })).toMatchObject({ ip: '198.51.100.4', userAgent: null });
    const token = await tokenFor(app.connection, (await userBy(await signUpAndConfirm()))!);
    expect(await outcomeOf(async () => signinLoad((await webEvent(app.connection, '/signin?next=%2Fsettings%2Fsecurity', { token })) as never))).toEqual({ redirect: { status: 303, location: '/settings/security' } });
    expect(await outcomeOf(async () => signinLoad((await webEvent(app.connection, '/signin?notice=reset')) as never))).toEqual({ data: { notice: 'reset' } });
  });
});

describe('sign in with a link', () => {
  it('emails a link, and the link page signs in on its button, once', async () => {
    const email = uniqueEmail();
    expect(await run(signin.link!, await webEvent(app.connection, '/signin?/link', { method: 'POST', form: { email } }))).toEqual({ data: { sent: email } });
    const token = String(linkIn(await app.catcher.waitFor(email), '/signin/link').searchParams.get('token'));
    expect(await outcomeOf(async () => linkLoad((await webEvent(app.connection, `/signin/link?token=${token}`)) as never))).toEqual({ data: { token } });
    const event = await webEvent(app.connection, '/signin/link', { method: 'POST', form: { token } });
    expect(await run(link.default!, event)).toEqual({ redirect: { status: 303, location: '/app' } });
    expect(event.cookies.sets.get('session')?.options).toMatchObject({ httpOnly: true });
    expect(await run(link.default!, await webEvent(app.connection, '/signin/link', { method: 'POST', form: { token } }))).toMatchObject({ failure: { status: 400, data: { errors: { form: 'This sign-in link was already used or has expired. Request a new one.' } } } });
  });

  it('refuses a bad email and a missing token', async () => {
    expect(await run(signin.link!, await webEvent(app.connection, '/signin?/link', { method: 'POST', form: { email: 'nope' } }))).toMatchObject({ failure: { status: 400, data: { errors: { email: 'Enter a valid email address' } } } });
    expect(await run(link.default!, await webEvent(app.connection, '/signin/link', { method: 'POST', form: {} }))).toMatchObject({ failure: { status: 400, data: { errors: { token: 'This link has no token. Request a new one.' } } } });
  });
});

describe('password reset', () => {
  it('says the same for any email, resets with the link, clears the cookie and asks to sign in again', async () => {
    const email = await signUpAndConfirm();
    const nobody = uniqueEmail('nobody');
    for (const target of [email, nobody]) expect(await run(reset.default!, await webEvent(app.connection, '/reset-password', { method: 'POST', form: { email: target } }))).toEqual({ data: { sent: target } });
    const token = String(linkIn(await app.catcher.waitFor(email, 'Reset your ClientSearch password'), '/reset-password/new').searchParams.get('token'));
    expect(await outcomeOf(async () => resetNewLoad((await webEvent(app.connection, `/reset-password/new?token=${token}`)) as never))).toEqual({ data: { token } });
    expect(await run(resetNew.default!, await webEvent(app.connection, '/reset-password/new', { method: 'POST', form: { token, password: 'short' } }))).toEqual({ failure: { status: 400, data: { errors: { password: 'Use at least 12 characters' }, values: { token } } } });
    const event = await webEvent(app.connection, '/reset-password/new', { method: 'POST', form: { token, password: 'my new long password' } });
    expect(await run(resetNew.default!, event)).toEqual({ redirect: { status: 303, location: '/signin?notice=reset' } });
    expect(event.cookies.deleted.has('session')).toBe(true);
    expect(await run(resetNew.default!, await webEvent(app.connection, '/reset-password/new', { method: 'POST', form: { token, password: 'my new long password' } }))).toEqual({
      failure: { status: 400, data: { errors: { form: 'This reset link was already used or has expired. Request a new one.' }, values: { token } } }
    });
    expect(await run(reset.default!, await webEvent(app.connection, '/reset-password', { method: 'POST', form: { email: 'x' } }))).toMatchObject({ failure: { status: 400 } });
  });
});

describe('sign out', () => {
  it('ends the session, logs it, clears the cookie, and works when already signed out', async () => {
    const user = (await userBy(await signUpAndConfirm()))!;
    const token = await tokenFor(app.connection, user);
    const event = await webEvent(app.connection, '/signout', { method: 'POST', token });
    expect(await run(signout.default!, event)).toEqual({ redirect: { status: 303, location: '/signin?notice=signed_out' } });
    expect(await app.connection.db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
    expect(event.cookies.deleted.has('session')).toBe(true);
    expect((await app.connection.db.select().from(securityEvents).where(eq(securityEvents.userId, user.id)).orderBy(securityEvents.id)).at(-1)).toMatchObject({ event: 'sign_out', succeeded: true });
    const anonymous = await webEvent(app.connection, '/signout', { method: 'POST' });
    expect(await run(signout.default!, anonymous)).toEqual({ redirect: { status: 303, location: '/signin?notice=signed_out' } });
  });

  it('sends anyone who opens the sign-out page to the home page for good', async () => {
    expect(await outcomeOf(() => signoutLoad({} as never))).toEqual({ redirect: { status: 308, location: '/' } });
  });
});
