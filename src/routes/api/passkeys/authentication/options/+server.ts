import { json } from '@sveltejs/kit';
import { appServices } from '#lib/server/app.js';
import { authenticationOptions } from '#lib/server/auth/passkeys.js';
import { waitingForSecondFactor } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { limitRequest, secondFactorLimits } from '#lib/server/limits.js';
import type { RequestHandler } from './$types';

/** Options for the second-factor passkey prompt; the challenge is stored against the waiting session. */
export const POST: RequestHandler = async event => {
  const { session } = waitingForSecondFactor(event);
  await limitRequest(event, secondFactorLimits(event, session.userId));
  return json(await authenticationOptions(webDatabase().db, event.locals.log, appServices().rp, session, new Date()));
};
