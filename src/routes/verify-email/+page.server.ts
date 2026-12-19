import { z } from 'zod';
import { authDepsFor } from '#lib/server/app.js';
import { verifyEmail } from '#lib/server/auth/flows.js';
import { linkToken } from '#lib/server/auth/requests.js';
import { formError, readForm } from '#lib/server/forms.js';
import { LIMITS, limitForm } from '#lib/server/limits.js';
import type { Actions, PageServerLoad } from './$types';

/** Shows a button rather than confirming on open, since mail scanners open links. */
export const load: PageServerLoad = ({ url }) => linkToken(url);

const tokenForm = z.object({ token: z.string().min(1, 'This link has no token. Sign in to get a new one.') });

export const actions: Actions = {
  default: async event => {
    const form = await readForm(event.request, tokenForm);
    if (!form.ok) return form.failure;
    const limited = await limitForm(event, [[LIMITS.signIn, event.getClientAddress()]]);
    if (limited) return limited;
    if (!(await verifyEmail(authDepsFor(event), form.data.token))) return formError(400, 'This confirmation link was already used or has expired. Sign in with your password to get a new one.');
    return { confirmed: true };
  }
};
