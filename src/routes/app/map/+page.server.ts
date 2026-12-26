import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { httpError } from '#lib/server/http-error.js';
import { leadQuery, leadsOf, markForm, markLead, searchName } from '#lib/server/map/leads.js';
import { mapSearchesOf } from '#lib/server/map/searches.js';
import { ownWorkspace } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const { id: workspaceId } = await ownWorkspace(event, 'map searches');
  const { log } = event.locals;
  const query = leadQuery.safeParse(Object.fromEntries(event.url.searchParams));
  if (!query.success) {
    log.warn({ workspaceId, fields: query.error.issues.map(issue => issue.path[0]) }, 'Businesses not listed: the address asks for something the list does not have');
    httpError(event.locals, 400, 'This address asks for a list of businesses that does not exist.');
  }
  const { db } = webDatabase();
  const searches = (await mapSearchesOf(db, log, workspaceId)).map(search => ({ id: search.id, name: searchName(search) }));
  return { query: query.data, searches, ...(await leadsOf(db, log, workspaceId, query.data)) };
};

export const actions: Actions = {
  mark: async event => {
    const { id: workspaceId } = await ownWorkspace(event, 'map searches');
    const form = await readForm(event.request, markForm);
    if (!form.ok) return form.failure;
    const { business: businessId, status } = form.data;
    if (!(await markLead(webDatabase().db, event.locals.log, { workspaceId, businessId }, status))) return formError(404, 'That business is not on your list any more.');
    return { marked: status };
  }
};
