import type { RequestEvent } from '@sveltejs/kit';
import type { Logger } from 'pino';
import { z } from 'zod';
import { pauseEmails, senderOfEmailKey, stopClientEmails, stopEmails, stopWatchEmails } from '#lib/server/alerts/settings.js';
import { linkToken } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { LIMITS, limitForm } from '#lib/server/limits.js';
import type { Actions, PageServerLoad } from './$types';

const NO_SUCH_LINK = 'This link does not work. Open the newest email, or sign in and change your emails under Searches, Clients or New listings.';
const linkForm = z.object({ token: z.uuid(NO_SUCH_LINK) });

/** The link only shows buttons: mail scanners open links, and opening one must not pause anything. */
export const load: PageServerLoad = async ({ url, locals }) => {
  const { token } = linkToken(url);
  const key = linkForm.safeParse({ token });
  const sender = key.success ? await senderOfEmailKey(webDatabase().db, locals.log, key.data.token) : null;
  return { token, stop: url.searchParams.get('do') === 'stop', sender: sender && { name: sender.name, kind: sender.kind, on: sender.on, paused: sender.pausedAt !== null, anyOn: sender.anyOn }, noSuchLink: NO_SUCH_LINK };
};

type Sender = NonNullable<Awaited<ReturnType<typeof senderOfEmailKey>>>;

/** Stops the emails of one search, client or watch. Only a search's are paused, since its own page resumes them. */
function quiet({ id, workspaceId, kind }: Sender, log: Logger): Promise<boolean> {
  const { db } = webDatabase();
  if (kind === 'client') return stopClientEmails(db, log, workspaceId, id);
  return kind === 'watch' ? stopWatchEmails(db, log, workspaceId, id) : pauseEmails(db, log, workspaceId, id, true, new Date());
}

/** Does one thing with the search, client or watch whose emails carry the link, without signing in: only that email's reader has it. */
async function change<T>(event: RequestEvent, make: (sender: Sender) => Promise<T>) {
  const form = await readForm(event.request, linkForm);
  if (!form.ok) return form.failure;
  const limited = await limitForm(event, [[LIMITS.emailAlerts, event.getClientAddress()]]);
  if (limited) return limited;
  const sender = await senderOfEmailKey(webDatabase().db, event.locals.log, form.data.token);
  if (!sender) return formError(404, NO_SUCH_LINK);
  return make(sender);
}

export const actions: Actions = {
  pause: event => change(event, async sender => ({ paused: await quiet(sender, event.locals.log) })),
  stop: event =>
    change(event, async ({ workspaceId }) => {
      await stopEmails(webDatabase().db, event.locals.log, workspaceId);
      return { stopped: true };
    })
};
