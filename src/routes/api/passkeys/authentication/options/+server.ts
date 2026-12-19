import { json } from '@sveltejs/kit';
import { appServices } from '#lib/server/app.js';
import { authenticationOptions } from '#lib/server/auth/passkeys.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { LIMITS, limitRequest } from '#lib/server/limits.js';
import type { RequestHandler } from './$types';

/** Options for the second-factor passkey prompt; the challenge is stored against the waiting session. */
export const POST: RequestHandler = async event => {
  const { session } = signedIn(event);
  await limitRequest(event, [[LIMITS.secondFactor, event.getClientAddress()]]);
  return json(await authenticationOptions(webDatabase().db, event.locals.log, appServices().rp, session, new Date()));
};
