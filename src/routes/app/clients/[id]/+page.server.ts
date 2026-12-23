import { hourText } from '#lib/server/alerts/schedule.js';
import { clientWorkspace } from '#lib/server/client-actions.js';
import { clientsOf, daysOf } from '#lib/server/clients.js';
import { locksOf } from '#lib/server/communities.js';
import { webDatabase } from '#lib/server/db/web.js';
import { httpError } from '#lib/server/http-error.js';
import { ordinaryTasks } from '#lib/server/ordinary.js';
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
  const days = await daysOf(db, log, id);
  // One its user hid, or marked won or lost, needs no reply any more.
  const open = days.flatMap(({ tasks }) => tasks.filter(({ status }) => status === 'new' || status === 'opened').map(task => task.id));
  const locks = await locksOf(db, log, workspace.id, open);
  return { client: { id, name, tasksPerDay, at: hourText(hour, timeZone), timeZone, nextAt }, searches: searches.map(({ name, pausedAt }) => ({ name, paused: pausedAt !== null })), days: days.map(({ tasks, ...day }) => ({ ...day, tasks: tasks.map(task => ({ ...task, lockedIn: locks.get(task.id)?.name ?? null })) })), first: await ordinaryTasks(db, log, workspace.id, locks.values()), months: await monthsOf(db, log, id), now: new Date() };
};
