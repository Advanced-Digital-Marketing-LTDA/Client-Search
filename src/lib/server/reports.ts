import { randomUUID } from 'node:crypto';
import { and, asc, count, desc, eq, isNotNull, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { ActionType } from './actions.js';
import type { Database, Queryable } from './db/client.js';
import { actions, clientReports, clients, finds, findScores, workspaces } from './db/schema.js';

/** A month as addresses name it, such as 2026-12. */
export const reportMonth = z.string().regex(/^[12]\d{3}-(?:0[1-9]|1[0-2])$/);
const firstOf = (month: string) => `${month}-01`;
/** The month a date is in. */
const monthOf = (day: string) => day.slice(0, 7);

/** Whether an action is in a client's report. Its table must be `actions`. */
export const inReport = sql<boolean>`exists (select 1 from ${clientReports} where ${clientReports.clientId} = ${actions.clientId} and ${clientReports.month} = date_trunc('month', ${actions.day})::date)`;

/** Whether the report that holds what was done for this client on this day is made. */
export async function isFinal(db: Queryable, { clientId, day }: { clientId: string | null; day: string | null }): Promise<boolean> {
  if (clientId === null || day === null) return false;
  return (await db.$count(clientReports, and(eq(clientReports.clientId, clientId), eq(clientReports.month, firstOf(monthOf(day)))))) > 0;
}

/**
 * Makes each client's report of every month that is over where the client is, that has something done for it and no
 * report yet, so a worker that was down makes up for it. Returns how many it made.
 */
export async function makeReports(db: Queryable, logger: Logger, now: Date): Promise<number> {
  const due = sql`${actions.day} < date_trunc('month', ${now}::timestamptz at time zone ${clients.timeZone})::date and not ${inReport}`;
  const made = await db.transaction(async tx => {
    // Waits for the changes being made to what was done, which hold their workspace, and for clients being deleted, and keeps later ones waiting.
    await tx.execute(sql`select ${workspaces.id} from ${workspaces} where ${workspaces.id} in (select ${actions.workspaceId} from ${actions} join ${clients} on ${clients.id} = ${actions.clientId} where ${due}) order by ${workspaces.id} for update`);
    await tx.execute(sql`select ${clients.id} from ${clients} where exists (select 1 from ${actions} where ${actions.clientId} = ${clients.id} and ${due}) order by ${clients.id} for key share`);
    const { rows } = await tx.execute<{ client_id: string; month: string }>(sql`
      insert into ${clientReports} (client_id, month)
      select distinct ${actions.clientId}, date_trunc('month', ${actions.day})::date
      from ${actions} join ${clients} on ${clients.id} = ${actions.clientId}
      where ${due}
      on conflict do nothing
      returning client_id, month::text`);
    return rows;
  });
  for (const { client_id: clientId, month } of made) logger.debug({ clientId, month }, 'Client report made');
  logger.debug({ made: made.length }, 'Client reports made');
  return made.length;
}

/** The months something was done for a client in, the newest first, with how much and whether its report is final. */
export async function monthsOf(db: Queryable, logger: Logger, clientId: string): Promise<{ month: string; done: number; final: boolean }[]> {
  const month = sql<string>`to_char(${actions.day}, 'YYYY-MM')`;
  const rows = await db
    .select({ month, done: count(), final: sql<boolean>`bool_or(${isNotNull(clientReports.month)})` })
    .from(actions)
    .leftJoin(clientReports, and(eq(clientReports.clientId, actions.clientId), sql`${clientReports.month} = date_trunc('month', ${actions.day})::date`))
    .where(and(eq(actions.clientId, clientId), isNotNull(actions.day)))
    .groupBy(month)
    .orderBy(desc(month));
  logger.debug({ clientId, months: rows.length }, 'Months of a client read');
  return rows;
}

/** One thing done for a client. */
export interface ReportedAction {
  id: string;
  day: string;
  type: ActionType;
  site: string;
  /** The group on that site it was in, such as r/pools, when the post's address names it. */
  community: string | null;
  title: string;
  url: string;
  ownUrl: string | null;
}

/** What was done for a client in a month. */
export interface Report {
  client: string;
  month: string;
  /** Whether the month is over and nothing in it changes any more. */
  final: boolean;
  actions: ReportedAction[];
}

/** The group a post's address names, such as r/pools on Reddit. */
export function communityOf(url: string): string | null {
  const { hostname, pathname } = new URL(url);
  const [, kind, name] = pathname.split('/');
  const isOn = (site: string) => hostname === site || hostname.endsWith(`.${site}`);
  if (!name) return null;
  if (isOn('reddit.com') && kind === 'r') return `r/${name}`;
  return (isOn('facebook.com') || isOn('linkedin.com')) && kind === 'groups' ? `groups/${name}` : null;
}

async function actionsIn(db: Queryable, clientId: string, month: string): Promise<ReportedAction[]> {
  const rows = await db
    .select({ id: actions.id, day: sql<string>`${actions.day}`, type: actions.type, site: finds.site, title: finds.title, summary: findScores.summary, url: finds.url, ownUrl: actions.ownUrl })
    .from(actions)
    .innerJoin(finds, eq(finds.id, actions.findId))
    .innerJoin(findScores, and(eq(findScores.workspaceId, actions.workspaceId), eq(findScores.findId, actions.findId)))
    .where(and(eq(actions.clientId, clientId), sql`date_trunc('month', ${actions.day})::date = ${firstOf(month)}`))
    .orderBy(asc(actions.doneAt), asc(actions.id));
  return rows.map(({ title, summary, ...row }) => ({ ...row, title: title ?? summary, community: communityOf(row.url) }));
}

/** What was done for a workspace's client in a month, with the key of the link that shares it, or null when the workspace has no such client or nothing was done then. */
export async function reportOf(db: Queryable, logger: Logger, workspaceId: string, clientId: string, month: string): Promise<(Report & { shareKey: string | null }) | null> {
  const [client] = await db
    .select({ name: clients.name, made: clientReports.month, shareKey: clientReports.shareKey })
    .from(clients)
    .leftJoin(clientReports, and(eq(clientReports.clientId, clients.id), eq(clientReports.month, firstOf(month))))
    .where(and(eq(clients.id, clientId), eq(clients.workspaceId, workspaceId)));
  const done = client ? await actionsIn(db, clientId, month) : [];
  logger.debug({ workspaceId, clientId, month, found: client !== undefined, actions: done.length }, 'Report of a client read');
  return client && done.length > 0 ? { client: client.name, month, final: client.made !== null, shareKey: client.shareKey, actions: done } : null;
}

/** The report a shared link shows, or null when no report is shared by it. The logs never hold the key. */
export async function sharedReport(db: Queryable, logger: Logger, shareKey: string): Promise<Report | null> {
  const [report] = await db.select({ clientId: clientReports.clientId, client: clients.name, month: clientReports.month }).from(clientReports).innerJoin(clients, eq(clients.id, clientReports.clientId)).where(eq(clientReports.shareKey, shareKey));
  logger.debug({ clientId: report?.clientId, month: report?.month, found: report !== undefined }, 'Shared report read');
  if (!report) return null;
  const month = monthOf(report.month);
  return { client: report.client, month, final: true, actions: await actionsIn(db, report.clientId, month) };
}

/** Turns the link that shares a final report of a workspace's client on or off. One turned off never works again. False when there is no such report. */
export async function shareReport(db: Database, logger: Logger, workspaceId: string, clientId: string, month: string, on: boolean): Promise<boolean> {
  const own = db.select({ id: clients.id }).from(clients).where(and(eq(clients.id, clientId), eq(clients.workspaceId, workspaceId)));
  const rows = await db
    .update(clientReports)
    .set({ shareKey: on ? sql`coalesce(${clientReports.shareKey}, ${randomUUID()}::uuid)` : null })
    .where(and(eq(clientReports.clientId, own), eq(clientReports.month, firstOf(month))))
    .returning({ month: clientReports.month });
  logger.debug({ workspaceId, clientId, month, on, found: rows.length > 0 }, 'Report sharing set');
  return rows.length > 0;
}
