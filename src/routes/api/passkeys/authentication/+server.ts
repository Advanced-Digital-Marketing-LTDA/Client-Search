import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { appServices, authDepsFor } from '#lib/server/app.js';
import { secondFactorWithPasskey } from '#lib/server/auth/flows.js';
import { clearSessionCookie, safeNext, setSessionCookie } from '#lib/server/auth/guard.js';
import { authenticationResponse, readJson, waitingForSecondFactor } from '#lib/server/auth/requests.js';
import { limitRequest, secondFactorLimits } from '#lib/server/limits.js';
import type { RequestHandler } from './$types';

const body = z.object({ response: authenticationResponse, next: z.string().nullable() });

/** Completes the second factor with a passkey and answers with where to go next. */
export const POST: RequestHandler = async event => {
  const { session } = waitingForSecondFactor(event);
  await limitRequest(event, secondFactorLimits(event, session.userId));
  const { response, next } = await readJson(event, body);
  const result = await secondFactorWithPasskey(authDepsFor(event), appServices().rp, session, response as never);
  if (result.kind === 'restart') {
    clearSessionCookie(event.cookies, event.url);
    return json({ message: 'Too many wrong attempts. Sign in again.' }, { status: 400 });
  }
  if (result.kind === 'wrong') return json({ message: result.reason }, { status: 400 });
  setSessionCookie(event.cookies, event.url, result.issued);
  return json({ location: safeNext(next) });
};
