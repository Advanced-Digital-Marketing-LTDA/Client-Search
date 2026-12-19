import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { appServices, requestContext } from '#lib/server/app.js';
import { recordEvent } from '#lib/server/auth/audit.js';
import { finishRegistration } from '#lib/server/auth/passkeys.js';
import { RECENT_SIGN_IN_MESSAGE, readJson, recentlySignedIn, registrationResponse } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import type { RequestHandler } from './$types';

const body = z.object({ name: z.string().trim().min(1).max(60), response: registrationResponse });

/** Saves a new passkey once its response matches the session's challenge. */
export const POST: RequestHandler = async event => {
  const now = new Date();
  const current = recentlySignedIn(event, now);
  if (!current) return json({ message: RECENT_SIGN_IN_MESSAGE }, { status: 403 });
  const { session, user } = current;
  const { name, response } = await readJson(event, body);
  const { db } = webDatabase();
  const outcome = await finishRegistration(db, event.locals.log, appServices().rp, session, user, response, name, now);
  await recordEvent(db, event.locals.log, requestContext(event), { event: 'passkey_added', succeeded: outcome.ok, userId: user.id, details: outcome.ok ? { passkeyId: outcome.passkey.id } : { reason: outcome.reason } });
  if (!outcome.ok) return json({ message: outcome.reason }, { status: 400 });
  return json({ id: outcome.passkey.id, name: outcome.passkey.name });
};
