import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { pauseEmails, searchOfEmailKey, stopEmails } from '#lib/server/alerts/settings.js';
import { linkToken } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { LIMITS, limitForm } from '#lib/server/limits.js';
import type { Actions, PageServerLoad } from './$types';

const NO_SUCH_LINK = 'This link does not work. Open the newest email, or sign in and change your emails under Searches.';
const linkForm = z.object({ token: z.uuid(NO_SUCH_LINK) });

/** The link only shows buttons: mail scanners open links, and opening one must not pause anything. */
export const load: PageServerLoad = async ({ url, locals }) => {
  const { token } = linkToken(url);
  const key = linkForm.safeParse({ token });
  const search = key.success ? await searchOfEmailKey(webDatabase().db, locals.log, key.data.token) : null;
  return { token, stop: url.searchParams.get('do') === 'stop', search: search && { name: search.name, on: search.on, paused: search.pausedAt !== null }, noSuchLink: NO_SUCH_LINK };
};

/** Does one thing with the search whose emails carry the link, without signing in: only that email's reader has it. */
async function change<T>(event: RequestEvent, make: (search: { id: string; workspaceId: string }) => Promise<T>) {
  const form = await readForm(event.request, linkForm);
  if (!form.ok) return form.failure;
  const limited = await limitForm(event, [[LIMITS.emailAlerts, event.getClientAddress()]]);
  if (limited) return limited;
  const search = await searchOfEmailKey(webDatabase().db, event.locals.log, form.data.token);
  if (!search) return formError(404, NO_SUCH_LINK);
  return make(search);
}

export const actions: Actions = {
  pause: event =>
    change(event, async ({ id, workspaceId }) => {
      await pauseEmails(webDatabase().db, event.locals.log, workspaceId, id, true, new Date());
      return { paused: true };
    }),
  stop: event =>
    change(event, async ({ workspaceId }) => {
      await stopEmails(webDatabase().db, event.locals.log, workspaceId);
      return { stopped: true };
    })
};
