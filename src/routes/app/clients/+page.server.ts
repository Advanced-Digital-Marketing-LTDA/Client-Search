import { z } from 'zod';
import { hourText } from '#lib/server/alerts/schedule.js';
import { clientWorkspace, standingsOf } from '#lib/server/client-actions.js';
import { clientsOf, deleteClient, lastDaysOf } from '#lib/server/clients.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await clientWorkspace(event);
  const { db } = webDatabase();
  const { log } = event.locals;
  const clients = await clientsOf(db, log, workspace.id);
  const days = await lastDaysOf(db, log, workspace.id);
  const { wait, reachable, standingOf } = await standingsOf(event, workspace);
  return {
    wait,
    reachable,
    clients: clients.map(({ id, name, tasksPerDay, hour, timeZone, notify, email }) => ({
      id,
      name,
      tasksPerDay,
      at: hourText({ hour, timeZone }),
      notify,
      email,
      last: days.get(id) ?? null,
      ...standingOf(id)
    }))
  };
};

const clientForm = z.object({ client: z.uuid('Pick a client from the list.') });

export const actions: Actions = {
  delete: async event => {
    const workspace = await clientWorkspace(event);
    const form = await readForm(event.request, clientForm);
    if (!form.ok) return form.failure;
    if (!(await deleteClient(webDatabase().db, event.locals.log, { workspaceId: workspace.id, clientId: form.data.client }))) return formError(404, 'That client is not there any more.');
    return { deleted: true };
  }
};
