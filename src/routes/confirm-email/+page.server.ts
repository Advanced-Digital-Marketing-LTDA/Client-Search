import { isActionFailure, redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { authDepsFor } from '#lib/server/app.js';
import { clearSessionCookie } from '#lib/server/auth/guard.js';
import { linkToken } from '#lib/server/auth/requests.js';
import { formError, readForm, unlessMailFails } from '#lib/server/forms.js';
import { limitForm, signInLimits } from '#lib/server/limits.js';
import { confirmEmailChange } from '#lib/server/privacy.js';
import type { Actions, PageServerLoad } from './$types';

/** Shows a button rather than changing the email on open, since mail scanners open links. */
export const load: PageServerLoad = ({ url }) => linkToken(url);

const confirmForm = z.object({ token: z.string().min(1, 'This link has no token. Ask for a new one in your privacy settings.') });

export const actions: Actions = {
  default: async event => {
    const form = await readForm(event.request, confirmForm);
    if (!form.ok) return form.failure;
    const limited = await limitForm(event, signInLimits(event));
    if (limited) return limited;
    const outcome = await unlessMailFails(
      event.locals.log,
      'Email change not done: the email was not sent',
      {},
      formError(503, 'We could not email your current address about the change, so your email was not changed. The link still works: try it again in a few minutes.'),
      () => confirmEmailChange(authDepsFor(event), form.data.token)
    );
    if (isActionFailure(outcome)) return outcome;
    if (outcome === 'invalid') return formError(400, 'This link was already used or has expired. Ask for a new one in your privacy settings.');
    if (outcome === 'taken') return formError(409, 'That email now belongs to another account, so your email was not changed.');
    clearSessionCookie(event.cookies, event.url);
    redirect(303, '/signin?notice=email_changed');
  }
};
