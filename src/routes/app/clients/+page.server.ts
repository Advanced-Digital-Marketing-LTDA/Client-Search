import { z } from 'zod';
import { failedEmails } from '#lib/server/alerts/email.js';
import { hourText } from '#lib/server/alerts/schedule.js';
import { isReachable } from '#lib/server/alerts/tasks.js';
import { clientWorkspace } from '#lib/server/client-actions.js';
import { clientsOf, deleteClient, lastDaysOf } from '#lib/server/clients.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { searchesOf } from '#lib/server/runner/searches.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await clientWorkspace(event);
  const { db } = webDatabase();
  const { log } = event.locals;
  const [clients, days, searches, failed] = [await clientsOf(db, log, workspace.id), await lastDaysOf(db, log, workspace.id), await searchesOf(db, log, workspace.id), await failedEmails(db, log, workspace.id, new Date())];
  return {
    reachable: await isReachable(db, workspace.id, new Date()),
    clients: clients.map(({ id, name, tasksPerDay, hour, timeZone, notify, email }) => ({
      id,
      name,
      tasksPerDay,
      at: hourText(hour, timeZone),
      notify,
      email,
      searches: searches.filter(search => search.clientId === id).map(search => ({ name: search.name, paused: search.pausedAt !== null })),
      last: days.get(id) ?? null,
      emailFailedAt: failed.get(id) ?? null
    }))
  };
};

const clientForm = z.object({ client: z.uuid('Pick a client from the list.') });

export const actions: Actions = {
  delete: async event => {
    const workspace = await clientWorkspace(event);
    const form = await readForm(event.request, clientForm);
    if (!form.ok) return form.failure;
    if (!(await deleteClient(webDatabase().db, event.locals.log, workspace.id, form.data.client))) return formError(404, 'That client is not there any more.');
    return { deleted: true };
  }
};
