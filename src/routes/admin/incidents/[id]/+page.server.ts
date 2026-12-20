import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { appServices } from '#lib/server/app.js';
import { signedInAdmin } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { readForm } from '#lib/server/forms.js';
import { httpError } from '#lib/server/http-error.js';
import { deadlinesFor, findIncident, formValues, incidentForm, toBrasilia, updateIncident } from '#lib/server/incidents.js';
import type { Actions, PageServerLoad } from './$types';

/** The incident id from the path; anything that is not a UUID can name no incident, so it is a 404 like an unknown one. */
function incidentId(event: Pick<RequestEvent, 'params' | 'locals'>): string {
  const id = z.uuid().safeParse(event.params.id);
  if (!id.success) httpError(event.locals, 404, 'Not Found');
  return id.data;
}

export const load: PageServerLoad = async event => {
  signedInAdmin(event, appServices().adminEmails);
  const incident = await findIncident(webDatabase().db, event.locals.log, incidentId(event));
  if (!incident) httpError(event.locals, 404, 'Not Found');
  return { id: incident.id, values: formValues(incident), recordedAt: toBrasilia(incident.createdAt), ...deadlinesFor(incident.discoveredAt) };
};

export const actions: Actions = {
  default: async event => {
    signedInAdmin(event, appServices().adminEmails);
    const id = incidentId(event);
    const form = await readForm(event.request, incidentForm(new Date()));
    if (!form.ok) return form.failure;
    const incident = await updateIncident(webDatabase().db, event.locals.log, id, form.data, new Date());
    if (!incident) httpError(event.locals, 404, 'Not Found');
    return { saved: true };
  }
};
