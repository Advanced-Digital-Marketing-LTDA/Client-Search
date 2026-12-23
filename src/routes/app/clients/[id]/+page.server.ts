import { hourText } from '#lib/server/alerts/schedule.js';
import { clientWorkspace } from '#lib/server/client-actions.js';
import { clientsOf, daysOf } from '#lib/server/clients.js';
import { webDatabase } from '#lib/server/db/web.js';
import { httpError } from '#lib/server/http-error.js';
import { pathId } from '#lib/server/path-id.js';
import { searchesOf } from '#lib/server/runner/searches.js';
import { monthsOf } from '#lib/server/reports.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await clientWorkspace(event);
  const { db } = webDatabase();
  const { log } = event.locals;
  const clientId = pathId(event);
  const client = (await clientsOf(db, log, workspace.id)).find(each => each.id === clientId);
  if (!client) httpError(event.locals, 404, 'Not Found');
  const { id, name, tasksPerDay, hour, timeZone, nextAt } = client;
  const searches = (await searchesOf(db, log, workspace.id)).filter(search => search.clientId === id);
  return { client: { id, name, tasksPerDay, at: hourText(hour, timeZone), timeZone, nextAt }, searches: searches.map(({ name, pausedAt }) => ({ name, paused: pausedAt !== null })), days: await daysOf(db, log, id), months: await monthsOf(db, log, id), now: new Date() };
};
