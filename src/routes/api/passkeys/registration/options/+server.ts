import { json } from '@sveltejs/kit';
import { appServices } from '#lib/server/app.js';
import { registrationOptions } from '#lib/server/auth/passkeys.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import type { RequestHandler } from './$types';

/** Options for adding a passkey; the challenge is stored against the signed-in session. */
export const POST: RequestHandler = async event => {
  const { session, user } = signedIn(event);
  return json(await registrationOptions(webDatabase().db, event.locals.log, appServices().rp, session, user, new Date()));
};
