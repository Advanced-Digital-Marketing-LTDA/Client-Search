import { redirect } from '@sveltejs/kit';
import { requestContext } from '#lib/server/app.js';
import { recordEvent } from '#lib/server/auth/audit.js';
import { clearSessionCookie } from '#lib/server/auth/guard.js';
import { endSession } from '#lib/server/auth/sessions.js';
import { webDatabase } from '#lib/server/db/web.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = () => redirect(303, '/');

export const actions: Actions = {
  default: async event => {
    const { session, user } = event.locals;
    if (session && user) {
      const { db } = webDatabase();
      await endSession(db, event.locals.log, session);
      await recordEvent(db, event.locals.log, requestContext(event), { event: 'sign_out', succeeded: true, userId: user.id });
    }
    clearSessionCookie(event.cookies, event.url);
    redirect(303, '/signin?notice=signed_out');
  }
};
