import { z } from 'zod';
import { authDepsFor } from '#lib/server/app.js';
import { verifyEmail } from '#lib/server/auth/flows.js';
import { linkToken } from '#lib/server/auth/requests.js';
import { fieldError, formError, readForm } from '#lib/server/forms.js';
import { LIMITS, limitForm } from '#lib/server/limits.js';
import type { Actions, PageServerLoad } from './$types';

/** Shows a form rather than confirming on open, since mail scanners open links. */
export const load: PageServerLoad = ({ url }) => linkToken(url);

const confirmForm = z.object({
  token: z.string().min(1, 'This link has no token. Sign in to get a new one.'),
  password: z.string().min(1, 'Enter the password you chose when you signed up.')
});

export const actions: Actions = {
  default: async event => {
    const form = await readForm(event.request, confirmForm, ['password']);
    if (!form.ok) return form.failure;
    const limited = await limitForm(event, [[LIMITS.signIn, event.getClientAddress()]]);
    if (limited) return limited;
    const outcome = await verifyEmail(authDepsFor(event), form.data.token, form.data.password);
    if (outcome === 'confirmed') return { confirmed: true };
    if (outcome === 'wrong_password') return fieldError(400, 'password', 'That is not the password this account was created with. If you did not create it, ignore the email, or sign in with an email link instead.');
    return formError(400, 'This confirmation link was already used or has expired. Sign in with your password to get a new one.');
  }
};
