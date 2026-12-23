import { appServices } from '#lib/server/app.js';
import { signedInAdmin } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { readForm } from '#lib/server/forms.js';
import { httpError } from '#lib/server/http-error.js';
import { deadlinesFor, findIncident, formValues, incidentForm, toBrasilia, updateIncident } from '#lib/server/incidents.js';
import { pathId } from '#lib/server/path-id.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  signedInAdmin(event, appServices().adminEmails);
  const incident = await findIncident(webDatabase().db, event.locals.log, pathId(event));
  if (!incident) httpError(event.locals, 404, 'Not Found');
  return { id: incident.id, values: formValues(incident), recordedAt: toBrasilia(incident.createdAt), ...deadlinesFor(incident) };
};

export const actions: Actions = {
  default: async event => {
    signedInAdmin(event, appServices().adminEmails);
    const id = pathId(event);
    const form = await readForm(event.request, incidentForm(new Date()));
    if (!form.ok) return form.failure;
    const incident = await updateIncident(webDatabase().db, event.locals.log, id, form.data, new Date());
    if (!incident) httpError(event.locals, 404, 'Not Found');
    return { saved: true };
  }
};
