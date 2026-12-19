import { redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { authDepsFor } from '#lib/server/app.js';
import { signUpWithPassword } from '#lib/server/auth/flows.js';
import { newPassword } from '#lib/server/auth/password.js';
import { emailField } from '#lib/server/auth/users.js';
import { readForm } from '#lib/server/forms.js';
import { emailLimits, limitForm } from '#lib/server/limits.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  if (locals.session?.stage === 'signed_in') redirect(303, '/app');
};

const signUpForm = z.object({ email: emailField, password: newPassword });

export const actions: Actions = {
  default: async event => {
    const form = await readForm(event.request, signUpForm, ['password']);
    if (!form.ok) return form.failure;
    const limited = await limitForm(event, emailLimits(event, form.data.email), { email: form.data.email });
    if (limited) return limited;
    await signUpWithPassword(authDepsFor(event), form.data.email, form.data.password);
    return { sent: form.data.email };
  }
};
