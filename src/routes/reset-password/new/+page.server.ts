import { redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { authDepsFor } from '#lib/server/app.js';
import { resetPassword } from '#lib/server/auth/flows.js';
import { clearSessionCookie } from '#lib/server/auth/guard.js';
import { newPassword } from '#lib/server/auth/password.js';
import { linkToken } from '#lib/server/auth/requests.js';
import { formError, readForm } from '#lib/server/forms.js';
import { LIMITS, limitForm } from '#lib/server/limits.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ url }) => linkToken(url);

const resetForm = z.object({ token: z.string().min(1, 'This link has no token. Request a new one.'), password: newPassword });

export const actions: Actions = {
  default: async event => {
    const form = await readForm(event.request, resetForm, ['password']);
    if (!form.ok) return form.failure;
    const limited = await limitForm(event, [[LIMITS.signIn, event.getClientAddress()]]);
    if (limited) return limited;
    if (!(await resetPassword(authDepsFor(event), form.data.token, form.data.password))) return formError(400, 'This reset link was already used or has expired. Request a new one.', { token: form.data.token });
    clearSessionCookie(event.cookies, event.url);
    redirect(303, '/signin?notice=reset');
  }
};
