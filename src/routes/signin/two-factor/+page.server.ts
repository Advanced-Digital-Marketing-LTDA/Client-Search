import { redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { appServices, authDepsFor } from '#lib/server/app.js';
import { secondFactorWithRecoveryCode, secondFactorWithTotp, type SecondFactorResult } from '#lib/server/auth/flows.js';
import { clearSessionCookie, safeNext, setSessionCookie } from '#lib/server/auth/guard.js';
import { waitingForSecondFactor } from '#lib/server/auth/requests.js';
import { secondFactorsOf } from '#lib/server/auth/users.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { limitForm, secondFactorLimits } from '#lib/server/limits.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const { session } = waitingForSecondFactor(event);
  return { factors: await secondFactorsOf(webDatabase().db, session.userId) };
};

const codeForm = z.object({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from your app') });
const recoveryForm = z.object({ code: z.string().trim().min(1, 'Enter one of your recovery codes') });

function settle(event: Parameters<Actions[string]>[0], result: SecondFactorResult) {
  if (result.kind === 'restart') {
    clearSessionCookie(event.cookies, event.url);
    redirect(303, '/signin?notice=restart');
  }
  if (result.kind === 'wrong') return formError(400, result.reason);
  setSessionCookie(event.cookies, event.url, result.issued);
  redirect(303, safeNext(event.url.searchParams.get('next')));
}

export const actions: Actions = {
  totp: async event => {
    const { session } = waitingForSecondFactor(event);
    const form = await readForm(event.request, codeForm);
    if (!form.ok) return form.failure;
    const limited = await limitForm(event, secondFactorLimits(event, session.userId));
    if (limited) return limited;
    return settle(event, await secondFactorWithTotp(authDepsFor(event), appServices().totpKey, session, form.data.code));
  },
  recovery: async event => {
    const { session } = waitingForSecondFactor(event);
    const form = await readForm(event.request, recoveryForm);
    if (!form.ok) return form.failure;
    const limited = await limitForm(event, secondFactorLimits(event, session.userId));
    if (limited) return limited;
    return settle(event, await secondFactorWithRecoveryCode(authDepsFor(event), session, form.data.code));
  }
};
