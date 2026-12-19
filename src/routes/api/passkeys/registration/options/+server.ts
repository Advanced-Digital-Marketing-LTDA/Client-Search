import { json } from '@sveltejs/kit';
import { appServices } from '#lib/server/app.js';
import { registrationOptions } from '#lib/server/auth/passkeys.js';
import { RECENT_SIGN_IN_MESSAGE, recentlySignedIn } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import type { RequestHandler } from './$types';

/** Options for adding a passkey; the challenge is stored against the signed-in session. */
export const POST: RequestHandler = async event => {
  const now = new Date();
  const current = recentlySignedIn(event, now);
  if (!current) return json({ message: RECENT_SIGN_IN_MESSAGE }, { status: 403 });
  return json(await registrationOptions(webDatabase().db, event.locals.log, appServices().rp, current.session, current.user, now));
};
