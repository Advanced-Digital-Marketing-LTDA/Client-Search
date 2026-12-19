import { redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { authDepsFor } from '#lib/server/app.js';
import { requestSignInLink, sendConfirmation, signInWithPassword } from '#lib/server/auth/flows.js';
import { safeNext } from '#lib/server/auth/guard.js';
import { landAfterFirstFactor } from '#lib/server/auth/landing.js';
import { emailField } from '#lib/server/auth/users.js';
import { formError, readForm } from '#lib/server/forms.js';
import { emailLimits, limitForm, signInLimits } from '#lib/server/limits.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, url }) => {
  if (locals.session?.stage === 'signed_in') redirect(303, safeNext(url.searchParams.get('next')));
  return { notice: url.searchParams.get('notice') };
};

const passwordForm = z.object({ email: emailField, password: z.string().min(1, 'Enter your password') });
const linkForm = z.object({ email: emailField });

export const actions: Actions = {
  password: async event => {
    const form = await readForm(event.request, passwordForm, ['password']);
    if (!form.ok) return form.failure;
    const values = { email: form.data.email };
    const limited = await limitForm(event, signInLimits(event), values);
    if (limited) return limited;
    const deps = authDepsFor(event);
    const result = await signInWithPassword(deps, form.data.email, form.data.password);
    if (result.kind === 'wrong') return formError(400, 'That email and password don’t match an account.', values);
    if (result.kind === 'paused') return formError(429, 'Too many wrong passwords. Wait 15 minutes, or sign in with an email link below.', values);
    if (result.kind === 'unconfirmed') {
      // Only an unconfirmed account gets an email here, so only it counts against the email limits.
      const mailLimited = await limitForm(event, emailLimits(event, form.data.email), values);
      if (mailLimited) return mailLimited;
      await sendConfirmation(deps, result.user);
      return formError(403, 'Confirm your email first. We sent you a new confirmation link.', values);
    }
    redirect(303, landAfterFirstFactor(event.cookies, event.url, result.issued, safeNext(event.url.searchParams.get('next'))));
  },
  link: async event => {
    const form = await readForm(event.request, linkForm);
    if (!form.ok) return form.failure;
    const limited = await limitForm(event, emailLimits(event, form.data.email), { email: form.data.email });
    if (limited) return limited;
    await requestSignInLink(authDepsFor(event), form.data.email);
    return { sent: form.data.email };
  }
};
