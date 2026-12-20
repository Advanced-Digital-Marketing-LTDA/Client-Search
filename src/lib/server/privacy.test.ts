import * as fc from 'fast-check';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueEmailToken } from './auth/email-tokens.js';
import { resetPassword } from './auth/flows.js';
import { createSession, endAllSessions, readSession } from './auth/sessions.js';
import { createUser, findUserByEmail, type User } from './auth/users.js';
import { accessLogs, emailTokens, finds, memberships, passkeys, recoveryCodes, securityEvents, sessions, totpCredentials, users, workspaceFinds, workspaces } from './db/schema.js';
import { acceptTerms } from './legal.js';
import { accountExport, confirmEmailChange, deleteAccount, renameWorkspace, requestEmailChange, workspaceName } from './privacy.js';
import { authDeps, CONTEXT, uniqueEmail } from './testing/auth.js';
import { appConnection } from './testing/database.js';
import { newFind } from './testing/finds.js';
import { captureLogs } from './testing/log-capture.js';
import { linkIn, startMailCatcher, type MailCatcher } from './testing/mail-catcher.js';

const connection = appConnection();
const { db } = connection;
let catcher: MailCatcher;
beforeAll(async () => {
  catcher = await startMailCatcher();
});
afterAll(async () => {
  await catcher.close();
  await connection.pool.end();
});

const deps = (logs = captureLogs(), now = new Date()) => authDeps(db, logs, catcher, now);
const newUser = (email = uniqueEmail()) => createUser(db, captureLogs().logger, { email, passwordHash: null, verified: true }, new Date());
const workspaceOf = async (user: User) => (await db.select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)))[0]!.id;
const eventsOf = (userId: string, event: string) =>
  db
    .select()
    .from(securityEvents)
    .where(and(eq(securityEvents.userId, userId), eq(securityEvents.event, event)));
const changeLink = async (email: string) => String(linkIn(await catcher.waitFor(email, 'Confirm your new email for ClientSearch'), '/confirm-email').searchParams.get('token'));

describe('workspaceName', () => {
  it('keeps a trimmed name of 1 to 80 characters and names the problem otherwise', async () => {
    await fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 80 }).filter(value => value.trim() === value && value !== ''), name => {
        expect(workspaceName.parse(` ${name} `)).toBe(name);
      })
    );
    expect(workspaceName.safeParse('   ').error?.issues[0]?.message).toBe('Give the workspace a name.');
    expect(workspaceName.safeParse('x'.repeat(81)).error?.issues[0]?.message).toBe('Keep the name to 80 characters or fewer.');
    expect(workspaceName.parse('x'.repeat(80))).toBe('x'.repeat(80));
  });
});

describe('accountExport', () => {
  it('holds the account, its workspaces with their finds, sessions, second factors and logs, and none of the secrets', async () => {
    const user = await newUser();
    const now = new Date('2026-12-20T10:00:00Z');
    await acceptTerms(db, captureLogs().logger, CONTEXT, user.id, now);
    const workspaceId = await workspaceOf(user);
    const find = await newFind(db);
    await db.insert(workspaceFinds).values({ workspaceId, findId: find.id, status: 'contacted', notes: 'Called them', savedAt: now });
    const session = await createSession(db, captureLogs().logger, user.id, 'signed_in', now);
    await db.insert(totpCredentials).values({ userId: user.id, secret: Buffer.from('totp-secret-bytes'), confirmedAt: now, createdAt: now });
    await db.insert(passkeys).values({ id: `key-${user.id}`, userId: user.id, name: 'Laptop', publicKey: Buffer.from('public'), counter: 0, transports: ['internal'] });
    await db.insert(recoveryCodes).values([
      { userId: user.id, codeHash: `${user.id}-a`.padEnd(64, '0') },
      { userId: user.id, codeHash: `${user.id}-b`.padEnd(64, '0'), usedAt: now }
    ]);
    await db.insert(accessLogs).values({ userId: user.id, ip: '203.0.113.9', method: 'GET', route: '/app', createdAt: now });
    const other = await newUser();
    await db.insert(accessLogs).values({ userId: other.id, ip: '203.0.113.10', method: 'GET', route: '/app' });
    const fresh = (await findUserByEmail(db, user.email))!;

    const logs = captureLogs();
    const exported = await accountExport(deps(logs, now), fresh);
    expect(exported).toMatchObject({
      exportedAt: now.toISOString(),
      account: { id: user.id, email: user.email, emailConfirmedAt: expect.any(Date), hasPassword: false, termsVersion: expect.any(String), termsAcceptedAt: now },
      workspaces: [{ id: workspaceId, name: 'My workspace', role: 'owner', finds: [{ url: find.url, site: find.site, title: find.title, snippet: find.snippet, status: 'contacted', notes: 'Called them', savedAt: now }] }],
      sessions: [{ stage: 'signed_in', createdAt: now }],
      twoFactor: { authenticatorApp: { confirmedAt: now, createdAt: now }, passkeys: [{ name: 'Laptop', transports: ['internal'] }], recoveryCodes: { unused: 1, used: 1 } },
      securityLog: [{ event: 'terms_accepted', succeeded: true, ip: CONTEXT.ip }],
      accessLog: [{ ip: '203.0.113.9', method: 'GET', route: '/app', createdAt: now }]
    });
    expect(Object.keys(exported.twoFactor.authenticatorApp!).sort()).toEqual(['confirmedAt', 'createdAt']);
    const text = JSON.stringify(exported);
    const secrets = ['passwordHash', 'publicKey', 'codeHash', 'secret', '"id":"' + `key-${user.id}`, '203.0.113.10', session.token, session.session.id, Buffer.from('totp-secret-bytes').toString('base64'), 'totp-secret-bytes'];
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(await eventsOf(user.id, 'data_exported')).toMatchObject([{ succeeded: true, createdAt: now }]);
    expect(logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Account data exported', userId: user.id, workspaces: 1, finds: 1 });
  });

  it('lists each find only under the workspace that holds it', async () => {
    const [user, owner] = [await newUser(), await newUser()];
    const [own, shared] = [await workspaceOf(user), await workspaceOf(owner)];
    await db.insert(memberships).values({ workspaceId: shared, userId: user.id, role: 'member' });
    const [mine, theirs] = [await newFind(db), await newFind(db)];
    await db.insert(workspaceFinds).values([
      { workspaceId: own, findId: mine.id },
      { workspaceId: shared, findId: theirs.id }
    ]);
    const exported = await accountExport(deps(), user);
    const urls = (id: string) => exported.workspaces.find(workspace => workspace.id === id)!.finds.map(find => find.url);
    expect(exported.workspaces.map(workspace => [workspace.id, workspace.role]).sort()).toEqual([[own, 'owner'], [shared, 'member']].sort());
    expect(urls(own)).toEqual([mine.url]);
    expect(urls(shared)).toEqual([theirs.url]);
  });

  it('gives an account with no workspace an empty list, and says whether it has a password', async () => {
    const user = await createUser(db, captureLogs().logger, { email: uniqueEmail(), passwordHash: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA', verified: true }, new Date());
    await db.delete(workspaces).where(eq(workspaces.id, await workspaceOf(user)));
    expect(await accountExport(deps(), user)).toMatchObject({ account: { hasPassword: true }, workspaces: [], sessions: [], securityLog: [], accessLog: [], twoFactor: { recoveryCodes: { unused: 0, used: 0 } } });
  });
});

describe('renameWorkspace', () => {
  it('renames only the workspace the user owns and records it', async () => {
    const [user, other] = [await newUser(), await newUser()];
    expect(await renameWorkspace(deps(), user, 'Pool Pros')).toBe(1);
    expect((await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, await workspaceOf(user))))[0]!.name).toBe('Pool Pros');
    expect((await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, await workspaceOf(other))))[0]!.name).toBe('My workspace');
    expect(await eventsOf(user.id, 'workspace_renamed')).toMatchObject([{ succeeded: true, details: { workspaces: 1 } }]);
  });

  it('changes nothing for a member who owns no workspace, and says so in the logs', async () => {
    const [owner, member] = [await newUser(), await newUser()];
    const shared = await workspaceOf(owner);
    await db.delete(workspaces).where(eq(workspaces.id, await workspaceOf(member)));
    await db.insert(memberships).values({ workspaceId: shared, userId: member.id, role: 'member' });
    const logs = captureLogs();
    expect(await renameWorkspace(deps(logs), member, 'Taken over')).toBe(0);
    expect((await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, shared)))[0]!.name).toBe('My workspace');
    expect(logs.lines()).toMatchObject([{ level: 40, msg: 'Workspace rename refused: the user owns no workspace', userId: member.id }]);
    expect(await eventsOf(member.id, 'workspace_renamed')).toEqual([]);
  });
});

describe('changing the email', () => {
  it('moves the account to the new address once its link is opened, signs out every device and tells the old address', async () => {
    const user = await newUser();
    const session = await createSession(db, captureLogs().logger, user.id, 'signed_in', new Date());
    const next = uniqueEmail('moved');
    const requestLogs = captureLogs();
    await requestEmailChange(deps(requestLogs), user, next);
    expect(requestLogs.lines().filter(line => line.msg === 'Email sent').map(line => line.purpose)).toEqual(['change_email']);
    expect((await findUserByEmail(db, user.email))?.id).toBe(user.id);
    expect(await eventsOf(user.id, 'email_change_requested')).toMatchObject([{ succeeded: true }]);
    const token = await changeLink(next);
    const logs = captureLogs();
    expect(await confirmEmailChange(deps(logs), token)).toBe('changed');
    expect(await findUserByEmail(db, next)).toMatchObject({ id: user.id, emailVerifiedAt: expect.any(Date) });
    expect(await findUserByEmail(db, user.email)).toBeUndefined();
    expect(await readSession(db, captureLogs().logger, session.token, new Date())).toBeUndefined();
    const notice = await catcher.waitFor(user.email, 'Your ClientSearch email was changed');
    expect(notice.text).toContain(`changed to ${next}`);
    expect(await eventsOf(user.id, 'email_changed')).toMatchObject([{ succeeded: true, email: next }]);
    expect(logs.lines().at(-1)).toMatchObject({ level: 30, msg: 'Account email changed', userId: user.id });
    expect(logs.lines().filter(line => line.msg === 'Email sent').map(line => line.purpose)).toEqual(['email_changed']);
    expect(await confirmEmailChange(deps(), token)).toBe('invalid');
  });

  it('emails a note instead of a link when the new address already has an account, and changes nothing', async () => {
    const [user, owner] = [await newUser(), await newUser()];
    const logs = captureLogs();
    await requestEmailChange(deps(logs), user, owner.email);
    expect(logs.lines().filter(line => line.msg === 'Email sent').map(line => line.purpose)).toEqual(['email_in_use']);
    const note = await catcher.waitFor(owner.email, 'This email already has a ClientSearch account');
    expect(note.text).not.toContain('http');
    expect(await eventsOf(user.id, 'email_change_requested')).toMatchObject([{ succeeded: false, details: { reason: 'new email already has an account' } }]);
    expect(await db.select().from(emailTokens).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.purpose, 'change_email')))).toEqual([]);
  });

  it('changes nothing and keeps the link usable when the notice to the old address cannot be sent', async () => {
    const old = uniqueEmail('unreachable');
    const refusing = await startMailCatcher({ refuse: [old] });
    try {
      const user = await newUser(old);
      const next = uniqueEmail('moved');
      const viaRefusing = authDeps(db, captureLogs(), refusing);
      await requestEmailChange(viaRefusing, user, next);
      const token = String(linkIn(await refusing.waitFor(next, 'Confirm your new email for ClientSearch'), '/confirm-email').searchParams.get('token'));
      await expect(confirmEmailChange(viaRefusing, token)).rejects.toThrow('The email_changed email was not sent');
      expect((await db.select({ email: users.email }).from(users).where(eq(users.id, user.id)))[0]!.email).toBe(old);
      expect(await eventsOf(user.id, 'email_changed')).toEqual([]);
      expect(await confirmEmailChange(deps(), token)).toBe('changed');
    } finally {
      await refusing.close();
    }
  });

  it('refuses a link whose address was taken after it was sent', async () => {
    const user = await newUser();
    const next = uniqueEmail('raced');
    await requestEmailChange(deps(), user, next);
    const token = await changeLink(next);
    await newUser(next);
    const logs = captureLogs();
    expect(await confirmEmailChange(deps(logs), token)).toBe('taken');
    expect(logs.lines().filter(line => (line.level as number) >= 40)).toMatchObject([
      { level: 40, msg: 'Email change refused: the new address already has an account', userId: user.id, err: { cause: { code: '23505', constraint: 'users_email_unique' } } },
      { level: 40, msg: 'Security event recorded', event: 'email_changed' }
    ]);
    expect((await db.select({ email: users.email }).from(users).where(eq(users.id, user.id)))[0]!.email).toBe(user.email);
    expect(await eventsOf(user.id, 'email_changed')).toMatchObject([{ succeeded: false, details: { reason: 'new email already has an account' } }]);
    expect(await confirmEmailChange(deps(), token)).toBe('invalid');
  });

  it('cancels a pending link when the account signs out everywhere, resets its password or asks for another address', async () => {
    const pending = async (user: User) => {
      await requestEmailChange(deps(), user, uniqueEmail('pending'));
      return (await db.select({ id: emailTokens.id }).from(emailTokens).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.purpose, 'change_email')))).length;
    };
    const signedOut = await newUser();
    expect(await pending(signedOut)).toBe(1);
    const kept = await createSession(db, captureLogs().logger, signedOut.id, 'signed_in', new Date());
    await endAllSessions(db, captureLogs().logger, signedOut.id, kept.session);
    expect(await db.select().from(emailTokens).where(and(eq(emailTokens.userId, signedOut.id), eq(emailTokens.purpose, 'change_email')))).toEqual([]);

    const reset = await newUser();
    const first = uniqueEmail('first');
    await requestEmailChange(deps(), reset, first);
    const firstLink = await changeLink(first);
    const resetLink = await issueEmailToken(db, captureLogs().logger, { purpose: 'reset_password', email: reset.email, userId: reset.id }, new Date());
    expect(await resetPassword(deps(), resetLink, 'a long enough new password')).toBe(true);
    expect(await confirmEmailChange(deps(), firstLink)).toBe('invalid');

    const changed = await newUser();
    const [earlier, later] = [uniqueEmail('earlier'), uniqueEmail('later')];
    await requestEmailChange(deps(), changed, earlier);
    const earlierLink = await changeLink(earlier);
    await requestEmailChange(deps(), changed, later);
    expect(await confirmEmailChange(deps(), earlierLink)).toBe('invalid');
    expect(await confirmEmailChange(deps(), await changeLink(later))).toBe('changed');
  });

  it('moves one account and answers taken for the other when two links for the same address are opened at once', async () => {
    for (let round = 0; round < 5; round += 1) {
      const next = uniqueEmail('contested');
      const [first, second] = [await newUser(), await newUser()];
      await requestEmailChange(deps(), first, next);
      const firstLink = await changeLink(next);
      await requestEmailChange(deps(), second, next);
      const links = () => catcher.messages().filter(mail => mail.to.includes(next) && mail.subject === 'Confirm your new email for ClientSearch');
      await expect.poll(() => links().length).toBe(2);
      const secondLink = String(linkIn(links()[1]!, '/confirm-email').searchParams.get('token'));
      const outcomes = await Promise.all([confirmEmailChange(deps(), firstLink), confirmEmailChange(deps(), secondLink)]);
      expect(outcomes.sort()).toEqual(['changed', 'taken']);
      const owners = await db.select({ id: users.id }).from(users).where(eq(users.email, next));
      expect(owners).toHaveLength(1);
    }
  });

  it('fails loudly, and keeps the link, when the database refuses the new address for any other reason', async () => {
    const user = await newUser();
    // Stored addresses are lower case, so the database refuses this one with a check violation, not as taken.
    const shouting = await issueEmailToken(db, captureLogs().logger, { purpose: 'change_email', email: uniqueEmail('shout').toUpperCase(), userId: user.id }, new Date());
    await expect(confirmEmailChange(deps(), shouting)).rejects.toMatchObject({ cause: { code: '23514', constraint: 'users_email_is_lower_case' } });
    expect((await db.select({ usedAt: emailTokens.usedAt }).from(emailTokens).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.purpose, 'change_email'))))).toEqual([{ usedAt: null }]);
  });

  it('refuses an unknown, expired or other-purpose link', async () => {
    const user = await newUser();
    const at = new Date(Date.now() - Math.floor(Math.random() * 1e9));
    expect(await confirmEmailChange(deps(captureLogs(), at), 'not-a-token')).toBe('invalid');
    expect(await db.select().from(securityEvents).where(and(eq(securityEvents.event, 'email_changed'), eq(securityEvents.createdAt, at)))).toMatchObject([{ succeeded: false, userId: null, details: { reason: 'link invalid, used or expired' } }]);
    const expired = await issueEmailToken(db, captureLogs().logger, { purpose: 'change_email', email: uniqueEmail(), userId: user.id }, new Date(Date.now() - 2 * 60 * 60 * 1000));
    expect(await confirmEmailChange(deps(), expired)).toBe('invalid');
    const signIn = await issueEmailToken(db, captureLogs().logger, { purpose: 'sign_in', email: uniqueEmail(), userId: user.id }, new Date());
    expect(await confirmEmailChange(deps(), signIn)).toBe('invalid');
    const orphan = await issueEmailToken(db, captureLogs().logger, { purpose: 'change_email', email: uniqueEmail(), userId: null }, new Date());
    expect(await confirmEmailChange(deps(), orphan)).toBe('invalid');
    expect((await db.select({ email: users.email }).from(users).where(eq(users.id, user.id)))[0]!.email).toBe(user.email);
  });
});

describe('deleteAccount', () => {
  it('deletes the account, its own workspace and finds, and its sign-in records, and keeps the logs', async () => {
    const user = await newUser();
    const workspaceId = await workspaceOf(user);
    const find = await newFind(db);
    await db.insert(workspaceFinds).values({ workspaceId, findId: find.id, savedAt: new Date() });
    await createSession(db, captureLogs().logger, user.id, 'signed_in', new Date());
    await issueEmailToken(db, captureLogs().logger, { purpose: 'sign_in', email: user.email, userId: null }, new Date());
    await db.insert(accessLogs).values({ userId: user.id, ip: '203.0.113.9', method: 'GET', route: '/app' });
    const logs = captureLogs();
    expect(await deleteAccount(deps(logs), user)).toEqual({ workspaces: 1 });
    expect(await db.select().from(users).where(eq(users.id, user.id))).toEqual([]);
    expect(await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))).toEqual([]);
    expect(await db.select().from(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspaceId))).toEqual([]);
    expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
    expect(await db.select().from(emailTokens).where(eq(emailTokens.email, user.email))).toEqual([]);
    expect(await db.select({ id: finds.id }).from(finds).where(eq(finds.id, find.id))).toHaveLength(1);
    expect(await db.select({ userId: accessLogs.userId }).from(accessLogs).where(eq(accessLogs.userId, user.id))).toEqual([{ userId: user.id }]);
    expect(await db.select({ userId: securityEvents.userId, succeeded: securityEvents.succeeded, details: securityEvents.details }).from(securityEvents).where(and(eq(securityEvents.email, user.email), eq(securityEvents.event, 'account_deleted')))).toEqual([{ userId: null, succeeded: true, details: { userId: user.id, workspaces: 1 } }]);
    expect(logs.lines().at(-1)).toMatchObject({ level: 30, msg: 'Account deleted', userId: user.id, workspaces: 1 });
  });

  it('keeps a workspace that still has other members, and their access to it', async () => {
    const [owner, member] = [await newUser(), await newUser()];
    const shared = await workspaceOf(owner);
    await db.insert(memberships).values({ workspaceId: shared, userId: member.id, role: 'member' });
    expect(await deleteAccount(deps(), owner)).toEqual({ workspaces: 0 });
    expect(await db.select({ userId: memberships.userId }).from(memberships).where(eq(memberships.workspaceId, shared))).toEqual([{ userId: member.id }]);
    expect(await db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.id, [shared, await workspaceOf(member)]))).toHaveLength(2);
  });

  it('fails loudly and deletes nothing for an account that is already gone', async () => {
    const user = await newUser();
    await deleteAccount(deps(), user);
    await expect(deleteAccount(deps(), user)).rejects.toThrow(`Account deletion found no user ${user.id}`);
    expect(await db.select().from(securityEvents).where(and(eq(securityEvents.email, user.email), eq(securityEvents.event, 'account_deleted')))).toHaveLength(1);
  });
});
