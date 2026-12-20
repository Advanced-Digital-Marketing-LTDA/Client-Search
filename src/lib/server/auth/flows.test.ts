import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emailTokens, memberships, securityEvents, sessions, users, workspaces } from '../db/schema.js';
import { authDeps, startTotp, uniqueEmail } from '../testing/auth.js';
import { appConnection } from '../testing/database.js';
import { captureLogs } from '../testing/log-capture.js';
import { linkIn, startMailCatcher, type MailCatcher } from '../testing/mail-catcher.js';
import { issueEmailToken } from './email-tokens.js';
import { hashToken } from './tokens.js';
import { type AuthDeps, requestPasswordReset, sendConfirmation, requestSignInLink, resetPassword, signInWithLink, signInWithPassword, signUpWithPassword, verifyEmail } from './flows.js';
import { readSession } from './sessions.js';
import { createUser } from './users.js';
import { checkTotp } from './totp-credentials.js';
import { hotp, totpStep } from './totp.js';
import { PASSWORD_FAILURE_LIMIT } from './throttle.js';

const { db, pool } = appConnection();
let catcher: MailCatcher;
beforeAll(async () => {
  catcher = await startMailCatcher();
});
afterAll(async () => {
  await catcher.close();
  await pool.end();
});

const KEY = Buffer.alloc(32, 3);
const PASSWORD = 'correct horse battery staple';
const deps = (now = new Date()) => authDeps(db, captureLogs(), catcher, now);
const eventsFor = (email: string) => db.select().from(securityEvents).where(eq(securityEvents.email, email)).orderBy(securityEvents.id);

async function confirmedUser(email = uniqueEmail()) {
  await signUpWithPassword(deps(), email, PASSWORD);
  const token = linkIn(await catcher.waitFor(email, 'Confirm your email for ClientSearch'), '/verify-email').searchParams.get('token');
  expect(await verifyEmail(deps(), String(token), PASSWORD)).toBe('confirmed');
  const user = await db.query.users.findFirst({ where: eq(users.email, email) });
  if (!user) throw new Error('user missing');
  return user;
}

describe('signUpWithPassword', () => {
  it('creates an unconfirmed user with a hashed password and their own workspace, and emails a confirmation link', async () => {
    const email = uniqueEmail();
    await signUpWithPassword(deps(), email, PASSWORD);
    const user = await db.query.users.findFirst({ where: eq(users.email, email) });
    expect(user).toMatchObject({ email, emailVerifiedAt: null, passwordHash: expect.stringMatching(/^\$argon2id\$/) });
    const [membership] = await db.select({ role: memberships.role, name: workspaces.name }).from(memberships).innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId)).where(eq(memberships.userId, String(user?.id)));
    expect(membership).toEqual({ role: 'owner', name: 'My workspace' });
    const mail = await catcher.waitFor(email, 'Confirm your email for ClientSearch');
    expect(linkIn(mail, '/verify-email').origin).toBe('https://app.clientsearch.example');
    expect(mail.text).toContain('expires in 24 hours');
    expect(await eventsFor(email)).toMatchObject([{ event: 'sign_up', succeeded: true, userId: user?.id, ip: '203.0.113.7', userAgent: 'vitest' }]);
  });

  it('emails a note instead for an email that already has an account, and changes nothing', async () => {
    const user = await confirmedUser();
    await signUpWithPassword(deps(), user.email, 'another long password');
    const mail = await catcher.waitFor(user.email, 'You already have a ClientSearch account');
    expect(linkIn(mail, '/signin').href).toBe('https://app.clientsearch.example/signin');
    expect(await db.query.users.findFirst({ where: eq(users.id, user.id) })).toEqual(user);
    expect((await eventsFor(user.email)).at(-1)).toMatchObject({ event: 'sign_up', succeeded: false, userId: user.id, details: { reason: 'email already has an account' } });
  });
});

describe('verifyEmail', () => {
  it('works until 24 hours have passed, and not at 24 hours', async () => {
    const now = new Date();
    const email = uniqueEmail();
    await signUpWithPassword(deps(now), email, PASSWORD);
    const first = String(linkIn(await catcher.waitFor(email, 'Confirm your email for ClientSearch'), '/verify-email').searchParams.get('token'));
    expect(await verifyEmail(deps(new Date(now.getTime() + 24 * 60 * 60 * 1000)), first, PASSWORD)).toBe('invalid');
    const refused = await signInWithPassword(deps(now), email, PASSWORD);
    if (refused.kind !== 'unconfirmed') throw new Error(`expected unconfirmed, got ${refused.kind}`);
    await sendConfirmation(deps(now), refused.user);
    const mails = catcher.messages().filter(mail => mail.to.includes(email) && mail.subject === 'Confirm your email for ClientSearch');
    const second = String(linkIn(mails.at(-1)!, '/verify-email').searchParams.get('token'));
    expect(second).not.toBe(first);
    expect(await verifyEmail(deps(new Date(now.getTime() + 24 * 60 * 60 * 1000 - 1)), second, PASSWORD)).toBe('confirmed');
  });

  it('confirms once; the same link then fails and is logged', async () => {
    const email = uniqueEmail();
    await signUpWithPassword(deps(), email, PASSWORD);
    const token = String(linkIn(await catcher.waitFor(email), '/verify-email').searchParams.get('token'));
    const now = new Date();
    expect(await verifyEmail(deps(now), token, PASSWORD)).toBe('confirmed');
    expect((await db.query.users.findFirst({ where: eq(users.email, email) }))?.emailVerifiedAt).toEqual(now);
    // A time no other test uses, since this failure names no user or email to find it by.
    const retried = new Date(now.getTime() + 1234);
    expect(await verifyEmail(deps(retried), token, PASSWORD)).toBe('invalid');
    const failures = await db.select().from(securityEvents).where(and(eq(securityEvents.event, 'email_verified'), eq(securityEvents.succeeded, false), eq(securityEvents.createdAt, retried)));
    expect(failures).toMatchObject([{ userId: null, details: { reason: 'link invalid, used or expired' } }]);
  });

  it('refuses a sign-in link used as a confirmation link', async () => {
    const email = uniqueEmail();
    await requestSignInLink(deps(), email);
    expect(await verifyEmail(deps(), String(linkIn(await catcher.waitFor(email), '/signin/link').searchParams.get('token')), PASSWORD)).toBe('invalid');
  });

  it('confirms only with the password chosen at sign-up, so the owner of an address someone else signed up cannot adopt their password', async () => {
    const email = uniqueEmail();
    await signUpWithPassword(deps(), email, PASSWORD);
    const token = String(linkIn(await catcher.waitFor(email), '/verify-email').searchParams.get('token'));
    expect(await verifyEmail(deps(), token, 'a password the address owner guessed')).toBe('wrong_password');
    const user = await db.query.users.findFirst({ where: eq(users.email, email) });
    expect(user?.emailVerifiedAt).toBeNull();
    expect(await signInWithPassword(deps(), email, PASSWORD)).toEqual({ kind: 'unconfirmed', user });
    expect((await eventsFor(email)).filter(row => row.event === 'email_verified')).toMatchObject([{ succeeded: false, userId: user?.id, details: { reason: 'wrong password' } }]);
    expect(await verifyEmail(deps(), token, PASSWORD)).toBe('confirmed');
  });

  it('confirms once when the right password is sent twice at the same time', async () => {
    const email = uniqueEmail();
    await signUpWithPassword(deps(), email, PASSWORD);
    const token = String(linkIn(await catcher.waitFor(email), '/verify-email').searchParams.get('token'));
    expect((await Promise.all([verifyEmail(deps(), token, PASSWORD), verifyEmail(deps(), token, PASSWORD)])).sort()).toEqual(['confirmed', 'invalid']);
    expect((await eventsFor(email)).filter(row => row.event === 'email_verified').map(row => row.succeeded)).toEqual([true]);
  });

  it('refuses an account that no longer has a password, and leaves it as it was', async () => {
    const email = uniqueEmail();
    await signUpWithPassword(deps(), email, PASSWORD);
    const token = String(linkIn(await catcher.waitFor(email), '/verify-email').searchParams.get('token'));
    await requestSignInLink(deps(), email);
    expect(await signInWithLink(deps(), String(linkIn(await catcher.waitFor(email, 'Your ClientSearch sign-in link'), '/signin/link').searchParams.get('token')))).toBeDefined();
    const before = await db.query.users.findFirst({ where: eq(users.email, email) });
    expect(await verifyEmail(deps(), token, PASSWORD)).toBe('wrong_password');
    expect(await db.query.users.findFirst({ where: eq(users.email, email) })).toEqual(before);
  });
});

describe('signInWithPassword', () => {
  it('signs a confirmed user straight in when they have no second factor', async () => {
    const user = await confirmedUser();
    const result = await signInWithPassword(deps(), user.email, PASSWORD);
    expect(result).toMatchObject({ kind: 'signed_in', issued: { session: { userId: user.id, stage: 'signed_in' } } });
    if (result.kind !== 'signed_in') throw new Error('not signed in');
    expect((await readSession(db, captureLogs().logger, result.issued.token, new Date()))?.user.id).toBe(user.id);
    expect((await eventsFor(user.email)).at(-1)).toMatchObject({ event: 'sign_in_password', succeeded: true, details: { stage: 'signed_in' } });
  });

  it('waits for the second factor when the user has an authenticator app', async () => {
    const user = await confirmedUser();
    const now = new Date();
    const key = await startTotp(db, captureLogs().logger, KEY, user.id);
    expect(await checkTotp(db, captureLogs().logger, KEY, user.id, hotp(key, totpStep(now)), now, false)).toBe(true);
    expect(await signInWithPassword(deps(), user.email, PASSWORD)).toMatchObject({ kind: 'signed_in', issued: { session: { stage: 'second_factor' } } });
  });

  it('gives the same answer for a wrong password, an unknown email and a link-only account, and logs each', async () => {
    const user = await confirmedUser();
    const unknown = uniqueEmail('unknown');
    const linkOnly = uniqueEmail('link');
    await requestSignInLink(deps(), linkOnly);
    expect(await signInWithLink(deps(), String(linkIn(await catcher.waitFor(linkOnly), '/signin/link').searchParams.get('token')))).toBeDefined();
    for (const [email, password] of [[user.email, 'not the password'], [unknown, PASSWORD], [linkOnly, PASSWORD]] as const) {
      expect(await signInWithPassword(deps(), email, password)).toEqual({ kind: 'wrong' });
      expect((await eventsFor(email)).at(-1)).toMatchObject({ event: 'sign_in_password', succeeded: false, details: { reason: 'wrong email or password' } });
    }
    expect((await eventsFor(unknown)).at(-1)?.userId).toBeNull();
  });

  it('refuses an unconfirmed email with its user and sends no email itself', async () => {
    const email = uniqueEmail();
    await signUpWithPassword(deps(), email, PASSWORD);
    await catcher.waitFor(email);
    const before = catcher.messages().filter(mail => mail.to.includes(email)).length;
    const user = await db.query.users.findFirst({ where: eq(users.email, email) });
    expect(await signInWithPassword(deps(), email, PASSWORD)).toEqual({ kind: 'unconfirmed', user });
    expect(catcher.messages().filter(mail => mail.to.includes(email))).toHaveLength(before);
    expect((await eventsFor(email)).at(-1)).toMatchObject({ event: 'sign_in_password', succeeded: false, details: { reason: 'email not confirmed' } });
  });

  it('pauses password sign-in after ten wrong passwords in 15 minutes, even for the right one, and resumes after', async () => {
    const user = await confirmedUser();
    for (let i = 0; i < PASSWORD_FAILURE_LIMIT; i += 1) expect(await signInWithPassword(deps(), user.email, `wrong ${i}`)).toEqual({ kind: 'wrong' });
    const logs = captureLogs();
    expect(await signInWithPassword(authDeps(db, logs, catcher), user.email, PASSWORD)).toEqual({ kind: 'paused' });
    expect(logs.lines().filter(line => line.msg === 'Password pause checked').map(({ recentWrongPasswords, paused }) => ({ recentWrongPasswords, paused }))).toEqual([{ recentWrongPasswords: PASSWORD_FAILURE_LIMIT, paused: true }]);
    expect((await eventsFor(user.email)).at(-1)).toMatchObject({ event: 'sign_in_password', succeeded: false, details: { reason: 'paused after too many failures' } });
    expect((await signInWithPassword(deps(new Date(Date.now() + 15 * 60 * 1000 + 1000)), user.email, PASSWORD)).kind).toBe('signed_in');
  });

  it('stops counting a failure once it is exactly 15 minutes old', async () => {
    const user = await confirmedUser();
    const then = new Date();
    for (let i = 0; i < PASSWORD_FAILURE_LIMIT; i += 1) expect(await signInWithPassword(deps(then), user.email, `wrong ${i}`)).toEqual({ kind: 'wrong' });
    expect((await signInWithPassword(deps(new Date(then.getTime() + 15 * 60 * 1000 - 1)), user.email, PASSWORD)).kind).toBe('paused');
    expect((await signInWithPassword(deps(new Date(then.getTime() + 15 * 60 * 1000)), user.email, PASSWORD)).kind).toBe('signed_in');
  });

  it('does not extend the pause for attempts made while paused, so nobody can hold an account paused', async () => {
    const user = await confirmedUser();
    const then = new Date();
    for (let i = 0; i < PASSWORD_FAILURE_LIMIT; i += 1) expect(await signInWithPassword(deps(then), user.email, `wrong ${i}`)).toEqual({ kind: 'wrong' });
    const later = new Date(then.getTime() + 14 * 60 * 1000);
    for (let i = 0; i < PASSWORD_FAILURE_LIMIT; i += 1) expect(await signInWithPassword(deps(later), user.email, `wrong again ${i}`)).toEqual({ kind: 'paused' });
    expect((await signInWithPassword(deps(new Date(then.getTime() + 15 * 60 * 1000)), user.email, PASSWORD)).kind).toBe('signed_in');
  });

  it('does not count sign-ins refused for an unconfirmed email as wrong passwords', async () => {
    const email = uniqueEmail();
    await signUpWithPassword(deps(), email, PASSWORD);
    const user = await db.query.users.findFirst({ where: eq(users.email, email) });
    for (let i = 0; i < PASSWORD_FAILURE_LIMIT; i += 1) expect(await signInWithPassword(deps(), email, PASSWORD)).toEqual({ kind: 'unconfirmed', user });
    expect(await signInWithPassword(deps(), email, PASSWORD)).toEqual({ kind: 'unconfirmed', user });
  });
});

describe('sign-in links', () => {
  it('creates a confirmed, password-less account on first use, signs in, and works only once', async () => {
    const email = uniqueEmail();
    await requestSignInLink(deps(), email);
    const mail = await catcher.waitFor(email, 'Your ClientSearch sign-in link');
    expect(mail.text).toContain('expires in 15 minutes');
    const token = String(linkIn(mail, '/signin/link').searchParams.get('token'));
    const now = new Date();
    const issued = await signInWithLink(deps(now), token);
    expect(issued?.session.stage).toBe('signed_in');
    expect(await db.query.users.findFirst({ where: eq(users.email, email) })).toMatchObject({ passwordHash: null, emailVerifiedAt: now });
    expect(await signInWithLink(deps(), token)).toBeUndefined();
    expect((await eventsFor(email)).map(event => [event.event, event.succeeded])).toEqual([['sign_in_link_sent', true], ['sign_in_link', true]]);
  });

  it('leaves the link usable when the account cannot be made, so a failed first sign-in can be retried', async () => {
    // The users table holds lower-case emails only, so a link for this address fails when it makes the account.
    const email = uniqueEmail().toUpperCase();
    const token = await issueEmailToken(db, captureLogs().logger, { purpose: 'sign_in', email, userId: null }, new Date());
    await expect(signInWithLink(deps(), token)).rejects.toThrow();
    expect(await db.query.emailTokens.findFirst({ where: eq(emailTokens.id, hashToken(token)) })).toMatchObject({ usedAt: null });
    expect(await db.query.users.findFirst({ where: eq(users.email, email) })).toBeUndefined();
  });

  it('confirms an unconfirmed password account and drops its password, which whoever signed up may have chosen', async () => {
    const email = uniqueEmail();
    await signUpWithPassword(deps(), email, PASSWORD);
    await requestSignInLink(deps(), email);
    const now = new Date();
    const logs = captureLogs();
    const at = { ...deps(now), logger: logs.logger };
    expect(await signInWithLink(at, String(linkIn(await catcher.waitFor(email, 'Your ClientSearch sign-in link'), '/signin/link').searchParams.get('token')))).toBeDefined();
    const user = await db.query.users.findFirst({ where: eq(users.email, email) });
    expect(user).toMatchObject({ emailVerifiedAt: now, passwordHash: null });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Unconfirmed password removed at first link sign-in', userId: user!.id }));
    expect((await eventsFor(email)).at(-1)).toMatchObject({ event: 'sign_in_link', succeeded: true, details: { stage: 'signed_in', unconfirmedPasswordRemoved: true } });
    expect((await signInWithPassword(deps(), email, PASSWORD)).kind).toBe('wrong');
  });

  it('records no removed password for an unconfirmed account that had none', async () => {
    const email = uniqueEmail();
    await createUser(db, captureLogs().logger, { email, passwordHash: null, verified: false }, new Date());
    await requestSignInLink(deps(), email);
    expect(await signInWithLink(deps(), String(linkIn(await catcher.waitFor(email, 'Your ClientSearch sign-in link'), '/signin/link').searchParams.get('token')))).toBeDefined();
    expect((await eventsFor(email)).at(-1)?.details).toEqual({ stage: 'signed_in' });
  });

  it('keeps the password of an account that was already confirmed', async () => {
    const { email } = await confirmedUser();
    await requestSignInLink(deps(), email);
    expect(await signInWithLink(deps(), String(linkIn(await catcher.waitFor(email, 'Your ClientSearch sign-in link'), '/signin/link').searchParams.get('token')))).toBeDefined();
    expect((await eventsFor(email)).at(-1)).toMatchObject({ event: 'sign_in_link', details: { stage: 'signed_in' } });
    expect((await eventsFor(email)).at(-1)?.details).not.toHaveProperty('unconfirmedPasswordRemoved');
    expect((await signInWithPassword(deps(), email, PASSWORD)).kind).toBe('signed_in');
  });

  it('waits for the second factor when the user has an authenticator app', async () => {
    const user = await confirmedUser();
    const key = await startTotp(db, captureLogs().logger, KEY, user.id);
    expect(await checkTotp(db, captureLogs().logger, KEY, user.id, hotp(key, totpStep(new Date())), new Date(), false)).toBe(true);
    await requestSignInLink(deps(), user.email);
    const issued = await signInWithLink(deps(), String(linkIn(await catcher.waitFor(user.email, 'Your ClientSearch sign-in link'), '/signin/link').searchParams.get('token')));
    expect(issued?.session.stage).toBe('second_factor');
  });

  it('expires after 15 minutes', async () => {
    const email = uniqueEmail();
    const now = new Date();
    await requestSignInLink(deps(now), email);
    const token = String(linkIn(await catcher.waitFor(email), '/signin/link').searchParams.get('token'));
    expect(await signInWithLink(deps(new Date(now.getTime() + 15 * 60 * 1000)), token)).toBeUndefined();
    expect((await eventsFor(email)).length).toBe(1);
  });
});

describe('password reset', () => {
  it('sets a new password, confirms the email and ends every session', async () => {
    const email = uniqueEmail();
    await signUpWithPassword(deps(), email, PASSWORD);
    await requestSignInLink(deps(), email);
    const issued = await signInWithLink(deps(), String(linkIn(await catcher.waitFor(email, 'Your ClientSearch sign-in link'), '/signin/link').searchParams.get('token')));
    await requestPasswordReset(deps(), email);
    const mail = await catcher.waitFor(email, 'Reset your ClientSearch password');
    expect(mail.text).toContain('expires in 30 minutes');
    const token = String(linkIn(mail, '/reset-password/new').searchParams.get('token'));
    expect(await resetPassword(deps(), token, 'a brand new long password')).toBe(true);
    expect(await db.select().from(sessions).where(eq(sessions.id, String(issued?.session.id)))).toEqual([]);
    expect(await signInWithPassword(deps(), email, PASSWORD)).toEqual({ kind: 'wrong' });
    expect((await signInWithPassword(deps(), email, 'a brand new long password')).kind).toBe('signed_in');
    expect(await resetPassword(deps(), token, 'yet another long password')).toBe(false);
    expect((await eventsFor(email)).filter(event => event.event === 'password_reset').map(event => [event.succeeded, event.details])).toEqual([[true, { sessionsEnded: 1 }]]);
  });

  it('works until 30 minutes have passed, and not at 30 minutes', async () => {
    const user = await confirmedUser();
    const now = new Date();
    await requestPasswordReset(deps(now), user.email);
    await requestPasswordReset(deps(now), user.email);
    const [late, early] = catcher.messages().filter(mail => mail.to.includes(user.email) && mail.subject === 'Reset your ClientSearch password').slice(-2).map(mail => String(linkIn(mail, '/reset-password/new').searchParams.get('token')));
    expect(await resetPassword(deps(new Date(now.getTime() + 30 * 60 * 1000)), String(late), 'a brand new long password')).toBe(false);
    expect(await resetPassword(deps(new Date(now.getTime() + 30 * 60 * 1000 - 1)), String(early), 'a brand new long password')).toBe(true);
  });

  it('refuses a link sent to an address the account no longer has, such as one issued while the address was changing', async () => {
    const user = await confirmedUser();
    const token = await issueEmailToken(db, captureLogs().logger, { purpose: 'reset_password', email: user.email, userId: user.id }, new Date());
    const moved = uniqueEmail('moved');
    await db.update(users).set({ email: moved }).where(eq(users.id, user.id));
    const logs = captureLogs();
    expect(await resetPassword(authDeps(db, logs, catcher, new Date()), token, 'a brand new long password')).toBe(false);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, userId: user.id, msg: 'Password reset refused: the link was sent to an address the account no longer has' }));
    expect((await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, user.id)))[0]?.passwordHash).toBe(user.passwordHash);
    expect((await signInWithPassword(deps(), moved, PASSWORD)).kind).toBe('signed_in');
  });

  it('sends nothing for an email without an account, and logs the request', async () => {
    const email = uniqueEmail('nobody');
    await requestPasswordReset(deps(), email);
    expect(catcher.messages().some(mail => mail.to.includes(email))).toBe(false);
    expect(await eventsFor(email)).toMatchObject([{ event: 'password_reset_requested', succeeded: false, details: { reason: 'no account' } }]);
  });
});

/** Sign-in steps whose audit entries carry a browser name of their own, so a test can read back exactly its own trail. */
function trail() {
  const userAgent = `trail-${randomUUID()}`;
  const logs = captureLogs();
  return {
    deps: (now = new Date()): AuthDeps => ({ ...authDeps(db, logs, catcher, now), context: { ip: '203.0.113.9', userAgent } }),
    events: async () =>
      (await db.select().from(securityEvents).where(eq(securityEvents.userAgent, userAgent)).orderBy(securityEvents.id)).map(({ event, succeeded, userId, email, details }) => ({ event, succeeded, userId, email, details })),
    mailPurposes: () => logs.lines().filter(line => line.msg === 'Sending email').map(line => line.purpose),
    created: () => logs.lines().filter(line => line.msg === 'User and workspace created').map(({ userId, verified }) => ({ userId, verified })),
    links: () =>
      logs
        .lines()
        .filter(line => ['Email link issued', 'Email link looked up', 'Email link checked'].includes(String(line.msg)))
        .map(({ msg, purpose, userId, found, accepted }) => ({ msg, purpose, userId, found, accepted }))
  };
}

describe('the audit trail', () => {
  it('records each step of a password account, with the emails it sent', async () => {
    const { deps: at, events, mailPurposes, links, created } = trail();
    const email = uniqueEmail();
    await signUpWithPassword(at(), email, PASSWORD);
    const confirm = String(linkIn(await catcher.waitFor(email, 'Confirm your email for ClientSearch'), '/verify-email').searchParams.get('token'));
    await signUpWithPassword(at(), email, PASSWORD);
    await catcher.waitFor(email, 'You already have a ClientSearch account');
    expect(await verifyEmail(at(), 'not-a-token', PASSWORD)).toBe('invalid');
    expect(await verifyEmail(at(), confirm, PASSWORD)).toBe('confirmed');
    expect(await signInWithPassword(at(), email, 'not the password')).toEqual({ kind: 'wrong' });
    expect((await signInWithPassword(at(), email, PASSWORD)).kind).toBe('signed_in');
    await requestPasswordReset(at(), email);
    const reset = String(linkIn(await catcher.waitFor(email, 'Reset your ClientSearch password'), '/reset-password/new').searchParams.get('token'));
    expect(await resetPassword(at(), 'not-a-token', 'a brand new long password')).toBe(false);
    expect(await resetPassword(at(), reset, 'a brand new long password')).toBe(true);
    const user = (await db.query.users.findFirst({ where: eq(users.email, email) }))!;
    const none = { userId: null, email: null };
    expect(await events()).toEqual([
      { event: 'sign_up', succeeded: true, userId: user.id, email, details: {} },
      { event: 'sign_up', succeeded: false, userId: user.id, email, details: { reason: 'email already has an account' } },
      { event: 'email_verified', succeeded: false, ...none, details: { reason: 'link invalid, used or expired' } },
      { event: 'email_verified', succeeded: true, userId: user.id, email, details: {} },
      { event: 'sign_in_password', succeeded: false, userId: user.id, email, details: { reason: 'wrong email or password' } },
      { event: 'sign_in_password', succeeded: true, userId: user.id, email, details: { stage: 'signed_in' } },
      { event: 'password_reset_requested', succeeded: true, userId: user.id, email, details: {} },
      { event: 'password_reset', succeeded: false, ...none, details: { reason: 'link invalid, used or expired' } },
      { event: 'password_reset', succeeded: true, userId: user.id, email, details: { sessionsEnded: 1 } }
    ]);
    expect(mailPurposes()).toEqual(['verify_email', 'account_exists', 'reset_password']);
    expect(created()).toEqual([{ userId: user.id, verified: false }]);
    expect(links()).toEqual([
      { msg: 'Email link issued', purpose: 'verify_email', userId: user.id },
      { msg: 'Email link looked up', purpose: 'verify_email', found: false },
      { msg: 'Email link looked up', purpose: 'verify_email', found: true },
      { msg: 'Email link looked up', purpose: 'verify_email', found: true },
      { msg: 'Email link checked', purpose: 'verify_email', accepted: true },
      { msg: 'Email link issued', purpose: 'reset_password', userId: user.id },
      { msg: 'Email link looked up', purpose: 'reset_password', found: false },
      { msg: 'Email link checked', purpose: 'reset_password', accepted: false },
      { msg: 'Email link looked up', purpose: 'reset_password', found: true },
      { msg: 'Email link checked', purpose: 'reset_password', accepted: true }
    ]);
  });

  it('records sign-in links, ties a link to an existing account, and keeps the first confirmation time', async () => {
    const { deps: at, events, mailPurposes } = trail();
    const email = uniqueEmail();
    const first = new Date(Date.now() - 60_000);
    await requestSignInLink(at(first), email);
    expect(await signInWithLink(at(first), String(linkIn(await catcher.waitFor(email, 'Your ClientSearch sign-in link'), '/signin/link').searchParams.get('token')))).toBeDefined();
    const user = (await db.query.users.findFirst({ where: eq(users.email, email) }))!;
    expect(await signInWithLink(at(), 'not-a-token')).toBeUndefined();
    await requestSignInLink(at(), email);
    const mails = catcher.messages().filter(mail => mail.to.includes(email));
    const token = String(linkIn(mails.at(-1)!, '/signin/link').searchParams.get('token'));
    expect(await db.query.emailTokens.findFirst({ where: eq(emailTokens.id, hashToken(token)) })).toMatchObject({ purpose: 'sign_in', email, userId: user.id });
    expect(await signInWithLink(at(), token)).toBeDefined();
    expect((await db.query.users.findFirst({ where: eq(users.id, user.id) }))?.emailVerifiedAt).toEqual(first);
    expect(await events()).toEqual([
      { event: 'sign_in_link_sent', succeeded: true, userId: null, email, details: {} },
      { event: 'sign_in_link', succeeded: true, userId: user.id, email, details: { stage: 'signed_in' } },
      { event: 'sign_in_link', succeeded: false, userId: null, email: null, details: { reason: 'link invalid, used or expired' } },
      { event: 'sign_in_link_sent', succeeded: true, userId: user.id, email, details: {} },
      { event: 'sign_in_link', succeeded: true, userId: user.id, email, details: { stage: 'signed_in' } }
    ]);
    expect(mailPurposes()).toEqual(['sign_in', 'sign_in']);
  });
});
