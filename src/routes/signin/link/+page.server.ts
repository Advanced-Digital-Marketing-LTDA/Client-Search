import { redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { authDepsFor } from '#lib/server/app.js';
import { signInWithLink } from '#lib/server/auth/flows.js';
import { landAfterFirstFactor } from '#lib/server/auth/landing.js';
import { linkToken } from '#lib/server/auth/requests.js';
import { formError, readForm } from '#lib/server/forms.js';
import { LIMITS, limitForm } from '#lib/server/limits.js';
import type { Actions, PageServerLoad } from './$types';

/** The link only shows a button: mail scanners open links, and opening one must not use it up. */
export const load: PageServerLoad = ({ url }) => linkToken(url);

const tokenForm = z.object({ token: z.string().min(1, 'This link has no token. Request a new one.') });

export const actions: Actions = {
  default: async event => {
    const form = await readForm(event.request, tokenForm);
    if (!form.ok) return form.failure;
    const limited = await limitForm(event, [[LIMITS.signIn, event.getClientAddress()]]);
    if (limited) return limited;
    const issued = await signInWithLink(authDepsFor(event), form.data.token);
    if (!issued) return formError(400, 'This sign-in link was already used or has expired. Request a new one.');
    redirect(303, landAfterFirstFactor(event.cookies, event.url, issued, '/app'));
  }
};
