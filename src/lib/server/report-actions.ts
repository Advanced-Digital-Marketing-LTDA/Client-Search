import type { RequestEvent } from '@sveltejs/kit';
import { clientWorkspace } from './client-actions.js';
import { webDatabase } from './db/web.js';
import { formError } from './forms.js';
import { httpError } from './http-error.js';
import { pathId } from './path-id.js';
import { reportMonth, reportOf, shareReport, type Report } from './reports.js';

type Event = Pick<RequestEvent, 'locals' | 'params'>;

/** The month in the path. One that is not a month can have no report, so it is a 404. */
function pathMonth(event: Event): string {
  const month = reportMonth.safeParse(event.params.month);
  if (!month.success) httpError(event.locals, 404, 'Not Found');
  return month.data;
}

/** The report the path names, of a client of the signed-in user's own workspace; a 404 when there is none. */
export async function ownReport(event: Event) {
  const workspace = await clientWorkspace(event);
  const report = await reportOf(webDatabase().db, event.locals.log, { workspaceId: workspace.id, clientId: pathId(event), month: pathMonth(event) });
  if (!report) httpError(event.locals, 404, 'Not Found');
  return report;
}

/** Turns the link that shares the path's report on or off. */
export async function shareAction(event: Event, on: boolean) {
  const workspace = await clientWorkspace(event);
  const asked = { workspaceId: workspace.id, clientId: pathId(event), month: pathMonth(event) };
  if (await shareReport(webDatabase().db, event.locals.log, asked, on)) return { shared: on };
  event.locals.log.warn({ ...asked, on }, 'Report not shared: it is not there, or its month is not over');
  return formError(404, 'There is no final report of this month to share.');
}

/** Downloads the path's report as a file. */
export async function reportFile(event: Event, extension: 'csv' | 'pdf', type: string, write: (report: Report) => BodyInit | Promise<BodyInit>): Promise<Response> {
  const report = await ownReport(event);
  return new Response(await write(report), { headers: { 'content-type': type, 'content-disposition': `attachment; filename="report-${report.month}.${extension}"`, 'cache-control': 'no-store' } });
}
