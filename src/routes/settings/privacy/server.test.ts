import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RECENT_SIGN_IN_MESSAGE } from '#lib/server/auth/requests.js';
import { createSession, endAllSessions, readSession } from '#lib/server/auth/sessions.js';
import { createUser, findUserByEmail, type User } from '#lib/server/auth/users.js';
import { emailTokens, memberships, securityEvents, users, workspaces } from '#lib/server/db/schema.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { linkIn } from '#lib/server/testing/mail-catcher.js';
import { outcomeOf, refusedEmail, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions as confirmActions, load as confirmLoad } from '../../confirm-email/+page.server.js';
import { GET as exportData } from './export/+server.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

type Run = (event: never) => unknown;
const run = (action: Run, event: unknown) => outcomeOf(() => action(event as never));
const SIGNED_OUT = 'A guarded route ran without a session; the auth hook did not run';
const newUser = (email = uniqueEmail()) => createUser(app.connection.db, captureLogs().logger, { email, passwordHash: null, verified: true }, new Date());
/** A session that signed in 20 minutes ago: signed in, but not recently enough for account changes. */
const staleToken = async (user: User) => (await createSession(app.connection.db, captureLogs().logger, user.id, 'signed_in', new Date(Date.now() - 20 * 60 * 1000))).token;
const post = async (action: string, token: string | undefined, form: Record<string, string>) => webEvent(app.connection, `/settings/privacy?/${action}`, { method: 'POST', token, form });
const workspaceIdOf = async (user: User) => (await app.connection.db.select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)))[0]!.id;
const WORKSPACE_NOT_FOUND = 'That workspace was not found.';
const SIGNED_OUT_MEANWHILE = 'You were signed out, so your email was not changed. Sign in again to try again.';
const workspaceNameOf = async (user: User) =>
  (await app.connection.db.select({ name: workspaces.name }).from(memberships).innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId)).where(eq(memberships.userId, user.id)))[0]?.name;

describe('the privacy settings page', () => {
  it('shows the email, the owned workspace and whether the sign-in is recent', async () => {
    const user = await newUser();
    const event = await webEvent(app.connection, '/settings/privacy', { token: await tokenFor(app.connection, user) });
    const logs = captureLogs();
    Object.assign(event.locals, { log: logs.logger });
    const workspace = { id: await workspaceIdOf(user), name: 'My workspace' };
    expect(await run(load as Run, event)).toEqual({ data: { email: user.email, workspace, recentSignIn: true } });
    expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Privacy settings shown', userId: user.id, workspaces: 1 }]);
    expect(await run(load as Run, await webEvent(app.connection, '/settings/privacy', { token: await staleToken(user) }))).toEqual({ data: { email: user.email, workspace, recentSignIn: false } });
  });

  it('shows no workspace to rename for a member who owns none', async () => {
    const [owner, member] = [await newUser(), await newUser()];
    const shared = (await app.connection.db.select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, owner.id)))[0]!.id;
    await app.connection.db.delete(memberships).where(eq(memberships.userId, member.id));
    await app.connection.db.insert(memberships).values({ workspaceId: shared, userId: member.id, role: 'member' });
    expect(await run(load as Run, await webEvent(app.connection, '/settings/privacy', { token: await tokenFor(app.connection, member) }))).toMatchObject({ data: { workspace: null } });
    expect(await run(actions.rename as Run, await post('rename', await tokenFor(app.connection, member), { workspace: shared, name: 'Mine now' }))).toEqual({ failure: { status: 404, data: { errors: { form: WORKSPACE_NOT_FOUND }, values: {} } } });
    expect(await workspaceNameOf(owner)).toBe('My workspace');
  });

  it('refuses every action for a signed-out visitor', async () => {
    await expect(run(load as Run, await webEvent(app.connection, '/settings/privacy'))).rejects.toThrow(SIGNED_OUT);
    for (const [action, form] of [
      ['rename', { workspace: randomUUID(), name: 'x' }],
      ['change_email', { email: uniqueEmail() }],
      ['delete', { confirm: 'x' }]
    ] as const) {
      await expect(run(actions[action] as Run, await post(action, undefined, form))).rejects.toThrow(SIGNED_OUT);
    }
    await expect(run(exportData as Run, await webEvent(app.connection, '/settings/privacy/export'))).rejects.toThrow(SIGNED_OUT);
  });
});

describe('renaming the workspace', () => {
  it('renames it, and refuses an empty or long name keeping what was typed', async () => {
    const user = await newUser();
    const token = await staleToken(user);
    const workspace = await workspaceIdOf(user);
    expect(await run(actions.rename as Run, await post('rename', token, { workspace, name: '  Pool Pros  ' }))).toEqual({ data: { renamed: 'Pool Pros' } });
    expect(await workspaceNameOf(user)).toBe('Pool Pros');
    expect(await run(actions.rename as Run, await post('rename', token, { workspace, name: ' ' }))).toEqual({ failure: { status: 400, data: { errors: { name: 'Give the workspace a name.' }, values: { workspace, name: ' ' } } } });
    expect(await run(actions.rename as Run, await post('rename', token, { workspace, name: 'x'.repeat(81) }))).toMatchObject({ failure: { status: 400, data: { errors: { name: 'Keep the name to 80 characters or fewer.' } } } });
    expect(await run(actions.rename as Run, await post('rename', token, { workspace: 'not-an-id', name: 'Pool Pros' }))).toMatchObject({ failure: { status: 400, data: { errors: { workspace: expect.any(String) } } } });
    expect(await workspaceNameOf(user)).toBe('Pool Pros');
  });

  it('answers another user’s workspace as not found and leaves it alone', async () => {
    const [user, other] = [await newUser(), await newUser()];
    expect(await run(actions.rename as Run, await post('rename', await tokenFor(app.connection, user), { workspace: await workspaceIdOf(other), name: 'Mine now' }))).toEqual({
      failure: { status: 404, data: { errors: { form: WORKSPACE_NOT_FOUND }, values: {} } }
    });
    expect(await workspaceNameOf(other)).toBe('My workspace');
  });
});

describe('changing the email', () => {
  it('sends a link to the new address, which changes the email, signs out every device and clears the cookie', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    const next = uniqueEmail('new');
    expect(await run(actions.change_email as Run, await post('change_email', token, { email: next.toUpperCase() }))).toEqual({ data: { emailSent: next } });
    const link = linkIn(await app.catcher.waitFor(next, 'Confirm your new email for ClientSearch'), '/confirm-email');
    const linkTokenValue = String(link.searchParams.get('token'));
    expect(await run(confirmLoad as Run, await webEvent(app.connection, `${link.pathname}${link.search}`))).toEqual({ data: { token: linkTokenValue } });
    const confirm = await webEvent(app.connection, '/confirm-email', { method: 'POST', token, form: { token: linkTokenValue } });
    expect(await run(confirmActions.default as Run, confirm)).toEqual({ redirect: { status: 303, location: '/signin?notice=email_changed' } });
    expect(confirm.cookies.deleted.has('session')).toBe(true);
    expect((await findUserByEmail(app.connection.db, next))?.id).toBe(user.id);
    expect(await readSession(app.connection.db, captureLogs().logger, token, new Date())).toBeUndefined();
    expect(await run(confirmActions.default as Run, await webEvent(app.connection, '/confirm-email', { method: 'POST', form: { token: linkTokenValue } }))).toEqual({
      failure: { status: 400, data: { errors: { form: 'This link was already used or has expired. Ask for a new one in your privacy settings.' }, values: {} } }
    });
  });

  it('refuses a link whose address another account took first, and a form with no token', async () => {
    const user = await newUser();
    const next = uniqueEmail('taken');
    await run(actions.change_email as Run, await post('change_email', await tokenFor(app.connection, user), { email: next }));
    const linkTokenValue = String(linkIn(await app.catcher.waitFor(next, 'Confirm your new email for ClientSearch'), '/confirm-email').searchParams.get('token'));
    await newUser(next);
    expect(await run(confirmActions.default as Run, await webEvent(app.connection, '/confirm-email', { method: 'POST', form: { token: linkTokenValue } }))).toEqual({
      failure: { status: 409, data: { errors: { form: 'That email now belongs to another account, so your email was not changed.' }, values: {} } }
    });
    expect(await run(confirmActions.default as Run, await webEvent(app.connection, '/confirm-email', { method: 'POST', form: {} }))).toEqual({
      failure: { status: 400, data: { errors: { token: 'This link has no token. Ask for a new one in your privacy settings.' }, values: { token: '' } } }
    });
  });

  it('refuses the same address, a bad address and a sign-in that is not recent, and sends nothing', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    expect(await run(actions.change_email as Run, await post('change_email', token, { email: user.email }))).toEqual({ failure: { status: 400, data: { errors: { email: 'That is already your email.' }, values: { email: user.email } } } });
    expect(await run(actions.change_email as Run, await post('change_email', token, { email: 'not an email' }))).toMatchObject({ failure: { status: 400, data: { errors: { email: expect.any(String) } } } });
    const next = uniqueEmail('late');
    expect(await run(actions.change_email as Run, await post('change_email', await staleToken(user), { email: next }))).toEqual({ failure: { status: 403, data: { errors: { form: RECENT_SIGN_IN_MESSAGE }, values: {} } } });
    expect(await app.connection.db.select().from(emailTokens).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.purpose, 'change_email')))).toEqual([]);
  });

  it('answers the same for an address that already has an account, and makes no link', async () => {
    const [user, owner] = [await newUser(), await newUser()];
    expect(await run(actions.change_email as Run, await post('change_email', await tokenFor(app.connection, user), { email: owner.email }))).toEqual({ data: { emailSent: owner.email } });
    expect(await app.connection.db.select().from(emailTokens).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.purpose, 'change_email')))).toEqual([]);
  });

  it('sends no link when the session was signed out while the request was on its way', async () => {
    const user = await newUser();
    const event = await post('change_email', await tokenFor(app.connection, user), { email: uniqueEmail('late') });
    await endAllSessions(app.connection.db, captureLogs().logger, user.id);
    expect(await run(actions.change_email as Run, event)).toEqual({ failure: { status: 401, data: { errors: { form: SIGNED_OUT_MEANWHILE }, values: {} } } });
    expect(await app.connection.db.select().from(emailTokens).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.purpose, 'change_email')))).toEqual([]);
  });

  it('moves only the account the link was made for, whoever opens it', async () => {
    const [owner, other] = [await newUser(), await newUser()];
    const next = uniqueEmail('owner');
    await run(actions.change_email as Run, await post('change_email', await tokenFor(app.connection, owner), { email: next }));
    const linkTokenValue = String(linkIn(await app.catcher.waitFor(next, 'Confirm your new email for ClientSearch'), '/confirm-email').searchParams.get('token'));
    const otherToken = await tokenFor(app.connection, other);
    await run(confirmActions.default as Run, await webEvent(app.connection, '/confirm-email', { method: 'POST', token: otherToken, form: { token: linkTokenValue } }));
    expect((await findUserByEmail(app.connection.db, next))?.id).toBe(owner.id);
    expect((await findUserByEmail(app.connection.db, other.email))?.id).toBe(other.id);
    expect((await readSession(app.connection.db, captureLogs().logger, otherToken, new Date()))?.user.id).toBe(other.id);
  });

  it('says the email was not sent, and changes nothing, when the mail server refuses the link', async () => {
    const user = await newUser();
    const next = refusedEmail('new');
    const event = await post('change_email', await tokenFor(app.connection, user), { email: next });
    const logs = captureLogs();
    Object.assign(event.locals, { log: logs.logger });
    expect(await run(actions.change_email as Run, event)).toEqual({ failure: { status: 503, data: { errors: { form: `We could not send the email to ${next}. Try again in a few minutes.` }, values: { email: next } } } });
    expect(logs.lines().filter(line => (line.level as number) >= 50)).toMatchObject([{ level: 50, msg: 'Email change not started: the email was not sent', userId: user.id, err: { name: 'MailNotSent', purpose: 'change_email' } }]);
    expect((await findUserByEmail(app.connection.db, user.email))?.id).toBe(user.id);
  });

  it('says the email was not changed and the link still works when the old address cannot be told', async () => {
    const user = await newUser(refusedEmail('old'));
    const next = uniqueEmail('new');
    await run(actions.change_email as Run, await post('change_email', await tokenFor(app.connection, user), { email: next }));
    const linkTokenValue = String(linkIn(await app.catcher.waitFor(next, 'Confirm your new email for ClientSearch'), '/confirm-email').searchParams.get('token'));
    const event = await webEvent(app.connection, '/confirm-email', { method: 'POST', form: { token: linkTokenValue } });
    const logs = captureLogs();
    Object.assign(event.locals, { log: logs.logger });
    expect(await run(confirmActions.default as Run, event)).toEqual({
      failure: { status: 503, data: { errors: { form: 'We could not email your current address about the change, so your email was not changed. The link still works: try it again in a few minutes.' }, values: {} } }
    });
    expect(logs.lines().filter(line => (line.level as number) >= 50)).toMatchObject([{ level: 50, msg: 'Email change not done: the email was not sent', err: { name: 'MailNotSent', purpose: 'email_changed' } }]);
    expect((await findUserByEmail(app.connection.db, user.email))?.id).toBe(user.id);
    expect(await app.connection.db.select({ usedAt: emailTokens.usedAt }).from(emailTokens).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.purpose, 'change_email')))).toEqual([{ usedAt: null }]);
  });

  it('stops confirming after 30 tries from one address', async () => {
    const ip = '2001:db8::c0ff:ee';
    for (let attempt = 0; attempt < 30; attempt += 1) expect(await run(confirmActions.default as Run, await webEvent(app.connection, '/confirm-email', { method: 'POST', ip, form: { token: `guess-${attempt}` } }))).toMatchObject({ failure: { status: 400 } });
    expect(await run(confirmActions.default as Run, await webEvent(app.connection, '/confirm-email', { method: 'POST', ip, form: { token: 'one-more' } }))).toMatchObject({ failure: { status: 429 } });
  });

  it('stops after 5 links to one address', async () => {
    const user = await newUser();
    const token = await tokenFor(app.connection, user);
    const next = uniqueEmail('flood');
    for (let attempt = 0; attempt < 5; attempt += 1) expect(await run(actions.change_email as Run, await post('change_email', token, { email: next }))).toEqual({ data: { emailSent: next } });
    expect(await run(actions.change_email as Run, await post('change_email', token, { email: next }))).toMatchObject({ failure: { status: 429, data: { values: { email: next } } } });
  });
});

describe('downloading the data', () => {
  it('downloads the signed-in user’s own data as a JSON file that is never cached', async () => {
    const [user, other] = [await newUser(), await newUser()];
    const response = (await exportData((await webEvent(app.connection, '/settings/privacy/export', { token: await tokenFor(app.connection, user) })) as never)) as Response;
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename="clientsearch-data-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body).toMatchObject({ account: { id: user.id, email: user.email }, workspaces: [{ name: 'My workspace', role: 'owner', finds: [] }] });
    expect(JSON.stringify(body)).not.toContain(other.id);
  });

  it('needs a recent sign-in, and records nothing without one', async () => {
    const user = await newUser();
    await expect(exportData((await webEvent(app.connection, '/settings/privacy/export', { token: await staleToken(user) })) as never)).rejects.toMatchObject({ status: 403, body: { message: RECENT_SIGN_IN_MESSAGE } });
    expect(await app.connection.db.select().from(securityEvents).where(and(eq(securityEvents.userId, user.id), eq(securityEvents.event, 'data_exported')))).toEqual([]);
  });
});

describe('deleting the account', () => {
  it('deletes the account once the email is typed, clears the cookie and says so on the sign-in page', async () => {
    const user = await newUser();
    const event = await post('delete', await tokenFor(app.connection, user), { confirm: ` ${user.email.toUpperCase()} ` });
    expect(await run(actions.delete as Run, event)).toEqual({ redirect: { status: 303, location: '/signin?notice=deleted' } });
    expect(event.cookies.deleted.has('session')).toBe(true);
    expect(await app.connection.db.select().from(users).where(eq(users.id, user.id))).toEqual([]);
  });

  it('refuses a wrong confirmation or a sign-in that is not recent, and deletes nothing', async () => {
    const user = await newUser();
    expect(await run(actions.delete as Run, await post('delete', await tokenFor(app.connection, user), { confirm: 'someone@else.example' }))).toEqual({ failure: { status: 400, data: { errors: { confirm: `Type ${user.email} to confirm.` }, values: {} } } });
    expect(await run(actions.delete as Run, await post('delete', await tokenFor(app.connection, user), { confirm: ' ' }))).toEqual({ failure: { status: 400, data: { errors: { confirm: 'Type your email to confirm.' }, values: { confirm: ' ' } } } });
    expect(await run(actions.delete as Run, await post('delete', await staleToken(user), { confirm: user.email }))).toEqual({ failure: { status: 403, data: { errors: { form: RECENT_SIGN_IN_MESSAGE }, values: {} } } });
    expect(await app.connection.db.select({ id: users.id }).from(users).where(eq(users.id, user.id))).toEqual([{ id: user.id }]);
  });

  it('deletes only the signed-in user, whatever the form says', async () => {
    const [user, other] = [await newUser(), await newUser()];
    expect(await run(actions.delete as Run, await post('delete', await tokenFor(app.connection, user), { confirm: other.email }))).toMatchObject({ failure: { status: 400 } });
    expect(await app.connection.db.select({ id: users.id }).from(users).where(eq(users.id, other.id))).toEqual([{ id: other.id }]);
  });
});
