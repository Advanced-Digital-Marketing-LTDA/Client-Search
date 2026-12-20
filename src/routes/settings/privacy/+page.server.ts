import { isActionFailure, redirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { authDepsFor } from '#lib/server/app.js';
import { clearSessionCookie } from '#lib/server/auth/guard.js';
import { needsRecentSignIn, signedIn, signedInRecently } from '#lib/server/auth/requests.js';
import { emailField } from '#lib/server/auth/users.js';
import { memberships, workspaces } from '#lib/server/db/schema.js';
import { webDatabase } from '#lib/server/db/web.js';
import { fieldError, formError, readForm, unlessMailFails } from '#lib/server/forms.js';
import { emailLimits, limitForm } from '#lib/server/limits.js';
import { deleteAccount, renameWorkspace, requestEmailChange, workspaceName } from '#lib/server/privacy.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const { session, user } = signedIn(event);
  const rows = await webDatabase()
    .db.select({ id: workspaces.id, name: workspaces.name, role: memberships.role })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(eq(memberships.userId, user.id));
  event.locals.log.debug({ userId: user.id, workspaces: rows.length }, 'Privacy settings shown');
  const owned = rows.find(row => row.role === 'owner');
  return { email: user.email, workspace: owned ? { id: owned.id, name: owned.name } : null, recentSignIn: signedInRecently(session, new Date()) };
};

const renameForm = z.object({ workspace: z.uuid('Choose a workspace to rename.'), name: workspaceName });
const emailForm = z.object({ email: emailField });
const deleteForm = z.object({ confirm: z.string().trim().toLowerCase().min(1, 'Type your email to confirm.') });

export const actions: Actions = {
  rename: async event => {
    const { user } = signedIn(event);
    const form = await readForm(event.request, renameForm);
    if (!form.ok) return form.failure;
    if (!(await renameWorkspace(authDepsFor(event), user, form.data.workspace, form.data.name))) return formError(404, 'That workspace was not found.');
    return { renamed: form.data.name };
  },
  change_email: needsRecentSignIn(async (event, user) => {
    const form = await readForm(event.request, emailForm);
    if (!form.ok) return form.failure;
    if (form.data.email === user.email) return fieldError(400, 'email', 'That is already your email.', { email: form.data.email });
    const limited = await limitForm(event, emailLimits(event, form.data.email), { email: form.data.email });
    if (limited) return limited;
    const { email } = form.data;
    const sent = await unlessMailFails(
      event.locals.log,
      'Email change not started: the email was not sent',
      { userId: user.id },
      formError(503, `We could not send the email to ${email}. Try again in a few minutes.`, { email }),
      () => requestEmailChange(authDepsFor(event), signedIn(event), email)
    );
    if (isActionFailure(sent)) return sent;
    if (sent === 'signed_out') return formError(401, 'You were signed out, so your email was not changed. Sign in again to try again.');
    return { emailSent: email };
  }),
  delete: needsRecentSignIn(async (event, user) => {
    const form = await readForm(event.request, deleteForm);
    if (!form.ok) return form.failure;
    if (form.data.confirm !== user.email) return fieldError(400, 'confirm', `Type ${user.email} to confirm.`);
    await deleteAccount(authDepsFor(event), user);
    clearSessionCookie(event.cookies, event.url);
    redirect(303, '/signin?notice=deleted');
  })
};
