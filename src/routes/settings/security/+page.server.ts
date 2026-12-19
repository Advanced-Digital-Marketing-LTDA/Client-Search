import { z } from 'zod';
import { appServices, requestContext } from '#lib/server/app.js';
import { recordEvent, type SecurityEvent } from '#lib/server/auth/audit.js';
import { base32 } from '#lib/server/auth/base32.js';
import { passkeysOf, removePasskey } from '#lib/server/auth/passkeys.js';
import { qrDataUrl } from '#lib/server/auth/qr.js';
import { recoveryCodesLeft, removeRecoveryCodes, replaceRecoveryCodes } from '#lib/server/auth/recovery-codes.js';
import { RECENT_SIGN_IN_MESSAGE, recentlySignedIn, signedIn, signedInRecently } from '#lib/server/auth/requests.js';
import { endAllSessions } from '#lib/server/auth/sessions.js';
import { checkTotp, pendingTotpKey, removeTotp, startTotpSetup } from '#lib/server/auth/totp-credentials.js';
import { totpUri } from '#lib/server/auth/totp.js';
import { hasSecondFactor, isAdmin, secondFactorsOf, type User } from '#lib/server/auth/users.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const { session, user } = signedIn(event);
  const { db } = webDatabase();
  const { totpKey, adminEmails } = appServices();
  const pending = await pendingTotpKey(db, totpKey, user.id);
  const passkeys = await passkeysOf(db, user.id);
  return {
    email: user.email,
    admin: isAdmin(user.email, adminEmails),
    required: event.url.searchParams.has('required'),
    factors: await secondFactorsOf(db, user.id),
    pendingTotp: pending ? { secret: base32(pending), qr: qrDataUrl(totpUri(pending, user.email)) } : null,
    passkeys: passkeys.map(key => ({ id: key.id, name: key.name, createdAt: key.createdAt.toISOString(), lastUsedAt: key.lastUsedAt?.toISOString() ?? null })),
    recoveryCodesLeft: await recoveryCodesLeft(db, user.id),
    recentSignIn: signedInRecently(session, new Date())
  };
};

const codeForm = z.object({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from your app') });
const passkeyForm = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]+$/, 'Choose a passkey to remove') });

type Event = Parameters<Actions[string]>[0];

function audit(event: Event, entry: SecurityEvent) {
  return recordEvent(webDatabase().db, event.locals.log, requestContext(event), entry);
}

/** New recovery codes, made when the first second factor is added so the person is never left without a way back in. */
async function firstRecoveryCodes(event: Event, userId: string): Promise<string[] | undefined> {
  const { db } = webDatabase();
  if ((await recoveryCodesLeft(db, userId)) > 0) return undefined;
  const codes = await replaceRecoveryCodes(db, event.locals.log, userId);
  await audit(event, { event: 'recovery_codes_created', succeeded: true, userId });
  return codes;
}

/** Recovery codes stand in for a second factor, so they go with the last one; the next factor added brings new ones. */
async function dropCodesWithoutFactor(event: Event, userId: string): Promise<void> {
  const { db } = webDatabase();
  if (await hasSecondFactor(db, userId)) return;
  const removed = await removeRecoveryCodes(db, event.locals.log, userId);
  if (removed > 0) await audit(event, { event: 'recovery_codes_removed', succeeded: true, userId, details: { removed } });
}

/** Wraps an action that changes the second factors or recovery codes so it runs only for a recent sign-in. */
function needsRecentSignIn<T>(action: (event: Event, user: User) => Promise<T>) {
  return async (event: Event) => {
    const current = recentlySignedIn(event, new Date());
    if (!current) return formError(403, RECENT_SIGN_IN_MESSAGE);
    return action(event, current.user);
  };
}

export const actions: Actions = {
  totp_start: needsRecentSignIn(async (event, user) => {
    const key = await startTotpSetup(webDatabase().db, event.locals.log, appServices().totpKey, user.id);
    if (!key) return formError(409, 'An authenticator app is already set up. Remove it first.');
    return { started: true };
  }),
  totp_confirm: needsRecentSignIn(async (event, user) => {
    const form = await readForm(event.request, codeForm);
    if (!form.ok) return form.failure;
    const accepted = await checkTotp(webDatabase().db, event.locals.log, appServices().totpKey, user.id, form.data.code, new Date(), false);
    await audit(event, { event: 'totp_added', succeeded: accepted, userId: user.id });
    if (!accepted) return formError(400, 'That code is wrong. Check the time on your phone and try the newest code.');
    return { totpAdded: true, recoveryCodes: await firstRecoveryCodes(event, user.id) };
  }),
  totp_remove: needsRecentSignIn(async (event, user) => {
    const removed = await removeTotp(webDatabase().db, event.locals.log, user.id);
    await audit(event, { event: 'totp_removed', succeeded: removed, userId: user.id });
    if (!removed) return formError(404, 'No authenticator app is set up.');
    await dropCodesWithoutFactor(event, user.id);
    return { totpRemoved: true };
  }),
  passkey_added: needsRecentSignIn(async (event, user) => {
    if ((await passkeysOf(webDatabase().db, user.id)).length === 0) return formError(400, 'No passkey was added. Try again.');
    return { passkeyAdded: true, recoveryCodes: await firstRecoveryCodes(event, user.id) };
  }),
  passkey_remove: needsRecentSignIn(async (event, user) => {
    const form = await readForm(event.request, passkeyForm);
    if (!form.ok) return form.failure;
    const removed = await removePasskey(webDatabase().db, event.locals.log, user.id, form.data.id);
    await audit(event, { event: 'passkey_removed', succeeded: removed, userId: user.id, details: { passkeyId: form.data.id } });
    if (!removed) return formError(404, 'That passkey is not on your account.');
    await dropCodesWithoutFactor(event, user.id);
    return { passkeyRemoved: true };
  }),
  recovery_create: needsRecentSignIn(async (event, user) => {
    const { db } = webDatabase();
    if (!(await hasSecondFactor(db, user.id))) return formError(400, 'Add an authenticator app or a passkey first; recovery codes stand in for one.');
    const codes = await replaceRecoveryCodes(db, event.locals.log, user.id);
    await audit(event, { event: 'recovery_codes_created', succeeded: true, userId: user.id });
    return { recoveryCodes: codes };
  }),
  signout_everywhere: async event => {
    const { session, user } = signedIn(event);
    const ended = await endAllSessions(webDatabase().db, event.locals.log, user.id, session);
    await audit(event, { event: 'sign_out_everywhere', succeeded: true, userId: user.id, details: { sessionsEnded: ended } });
    return { signedOutOthers: ended };
  }
};
