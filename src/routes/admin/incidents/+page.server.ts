import { redirect } from '@sveltejs/kit';
import { appServices } from '#lib/server/app.js';
import { signedInAdmin } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { readForm } from '#lib/server/forms.js';
import { deadlinesFor, incidentForm, listIncidents, recordIncident, toBrasilia } from '#lib/server/incidents.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  signedInAdmin(event, appServices().adminEmails);
  const incidents = await listIncidents(webDatabase().db, event.locals.log);
  return {
    incidents: incidents.map(incident => ({
      id: incident.id,
      summary: incident.summary,
      discoveredAt: toBrasilia(incident.discoveredAt),
      decision: incident.decision,
      reported: incident.reportedToAnpdAt !== null,
      ...deadlinesFor(incident.discoveredAt)
    }))
  };
};

export const actions: Actions = {
  default: async event => {
    const { user } = signedInAdmin(event, appServices().adminEmails);
    const form = await readForm(event.request, incidentForm(new Date()));
    if (!form.ok) return form.failure;
    const incident = await recordIncident(webDatabase().db, event.locals.log, form.data, user.id);
    redirect(303, `/admin/incidents/${incident.id}`);
  }
};
