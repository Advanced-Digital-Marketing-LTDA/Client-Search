import { z } from 'zod';
import { authDepsFor } from '#lib/server/app.js';
import { requestPasswordReset } from '#lib/server/auth/flows.js';
import { emailField } from '#lib/server/auth/users.js';
import { readForm } from '#lib/server/forms.js';
import { emailLimits, limitForm } from '#lib/server/limits.js';
import type { Actions } from './$types';

const requestForm = z.object({ email: emailField });

export const actions: Actions = {
  default: async event => {
    const form = await readForm(event.request, requestForm);
    if (!form.ok) return form.failure;
    const limited = await limitForm(event, emailLimits(event, form.data.email), { email: form.data.email });
    if (limited) return limited;
    await requestPasswordReset(authDepsFor(event), form.data.email);
    return { sent: form.data.email };
  }
};
