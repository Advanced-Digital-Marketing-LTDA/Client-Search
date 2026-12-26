import { hourText } from '#lib/server/alerts/schedule.js';
import { clientWorkspace, standingsOf } from '#lib/server/client-actions.js';
import { clientsOf, daysOf } from '#lib/server/clients.js';
import { guarded, locksOf } from '#lib/server/communities.js';
import { webDatabase } from '#lib/server/db/web.js';
import { httpError } from '#lib/server/http-error.js';
import { ordinaryTasks } from '#lib/server/ordinary.js';
import { pathId } from '#lib/server/path-id.js';
import { monthsOf } from '#lib/server/reports.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await clientWorkspace(event);
  const { db } = webDatabase();
  const { log } = event.locals;
  const clientId = pathId(event);
  const client = (await clientsOf(db, log, workspace.id)).find(each => each.id === clientId);
  if (!client) httpError(event.locals, 404, 'Not Found');
  const { id, name, tasksPerDay, hour, timeZone, nextAt, notify } = client;
  const { wait, reachable, standingOf } = await standingsOf(event, workspace);
  const days = await daysOf(db, log, id);
  // One its user hid, or marked won or lost, needs no reply any more, so nothing goes first for it. Its link stays locked all the same, or marking a find lost would open it.
  const open = days.flatMap(({ tasks }) => tasks.filter(({ status }) => status === 'new' || status === 'opened').map(task => task.id));
  const locks = await locksOf(db, log, workspace.id, open);
  const shown = [];
  for (const { tasks, ...day } of days) shown.push({ ...day, tasks: await guarded(db, log, workspace.id, tasks) });
  return { client: { id, name, tasksPerDay, at: hourText({ hour, timeZone }), timeZone, nextAt, notify, ...standingOf(id) }, wait, reachable, days: shown, first: await ordinaryTasks(db, log, workspace.id, locks.values()), months: await monthsOf(db, log, id), now: new Date() };
};
