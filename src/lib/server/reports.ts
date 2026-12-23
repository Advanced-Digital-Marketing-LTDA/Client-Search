import { randomUUID } from 'node:crypto';
import { and, asc, count, desc, eq, isNotNull, lt, min, not, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { communityKey, communityOf } from '../search/communities.js';
import { SITE_IDS, siteOf } from '../search/sites.js';
import type { FreeSourceId } from './sources/source.js';
import type { ActionType } from './actions.js';
import { dayAt } from './alerts/schedule.js';
import type { Database, Queryable } from './db/client.js';
import { actions, clientReports, clients, communities, communityPosts, finds, findScores, workspaceFinds, workspaces } from './db/schema.js';
import { eachAlone } from './jobs/each-alone.js';

/** A month as addresses name it, such as 2026-12. */
export const reportMonth = z.string().regex(/^[12]\d{3}-(?:0[1-9]|1[0-2])$/);
const firstOf = (month: string) => `${month}-01`;
/** The month a date is in. */
const monthOf = (day: string) => day.slice(0, 7);

/** The first day of the month an action was done in. */
const monthStart = sql<string>`date_trunc('month', ${actions.day})::date::text`;

/** Whether an action is in a client's report. Its table must be `actions`. */
export const inReport = sql<boolean>`exists (select 1 from ${clientReports} where ${clientReports.clientId} = ${actions.clientId} and ${clientReports.month} = date_trunc('month', ${actions.day})::date)`;

/** Whether the report that holds what was done for this client on this day is made. */
export async function isFinal(db: Queryable, { clientId, day }: { clientId: string | null; day: string | null }): Promise<boolean> {
  if (clientId === null || day === null) return false;
  return (await db.$count(clientReports, and(eq(clientReports.clientId, clientId), eq(clientReports.month, firstOf(monthOf(day)))))) > 0;
}

/** Makes a client's reports that are due, and returns their months. */
async function makeReportsOf(db: Queryable, { workspaceId, clientId }: { workspaceId: string; clientId: string }, now: Date): Promise<string[]> {
  return db.transaction(async tx => {
    // Waits for the changes being made to what was done, which hold their workspace, and for the client being deleted, and keeps later ones waiting.
    await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('update');
    const [client] = await tx.select({ name: clients.name, timeZone: clients.timeZone }).from(clients).where(eq(clients.id, clientId)).for('key share');
    if (!client) return [];
    const months = await tx
      .selectDistinct({ month: monthStart })
      .from(actions)
      .where(and(eq(actions.clientId, clientId), lt(actions.day, firstOf(monthOf(dayAt(now, client.timeZone)))), not(inReport)))
      .orderBy(monthStart);
    if (months.length === 0) return [];
    const ratios = Object.fromEntries((await tx.select({ id: communities.id, ratio: communities.ratio }).from(communities).where(eq(communities.workspaceId, workspaceId))).map(({ id, ratio }) => [id, ratio]));
    await tx.insert(clientReports).values(months.map(({ month }) => ({ clientId, month, clientName: client.name, ratios })));
    return months.map(({ month }) => month);
  });
}

/**
 * Makes each client's report of every month that is over where the client is, that has something done for it and no
 * report yet, so a worker that was down makes up for it. Returns how many it made. A client whose reports fail does not
 * hold up the others.
 */
export async function makeReports(db: Queryable, logger: Logger, now: Date, signal: AbortSignal): Promise<number> {
  const open = await db
    .select({ workspaceId: clients.workspaceId, clientId: clients.id, timeZone: clients.timeZone, oldest: min(actions.day) })
    .from(actions)
    .innerJoin(clients, eq(clients.id, actions.clientId))
    .where(not(inReport))
    .groupBy(clients.id)
    .orderBy(asc(clients.id));
  let made = 0;
  await eachAlone(logger, 'make the reports of a client', open, signal, async ({ oldest, ...client }) => {
    // The app works out where a client's month ends, as it does the day of what was done: the database does not know every zone by the name the app does.
    if (oldest! >= firstOf(monthOf(dayAt(now, client.timeZone)))) return;
    const months = await makeReportsOf(db, client, now);
    for (const month of months) logger.debug({ clientId: client.clientId, month }, 'Client report made');
    made += months.length;
  });
  logger.debug({ made }, 'Client reports made');
  return made;
}

/** How much was done to sell, and how much without selling. */
export interface DoneCount {
  sales: number;
  ordinary: number;
}
const counted = { sales: count(actions.findId), ordinary: count(actions.postId) };

/** The months something was done for a client in, the newest first, with how much and whether its report is final. */
export async function monthsOf(db: Queryable, logger: Logger, clientId: string): Promise<(DoneCount & { month: string; final: boolean })[]> {
  const month = sql<string>`to_char(${actions.day}, 'YYYY-MM')`;
  const rows = await db
    .select({ month, ...counted, final: sql<boolean>`bool_or(${isNotNull(clientReports.month)})` })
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
  /** Done to sell, on a find; otherwise it is an ordinary interaction. */
  sales: boolean;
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
  /** The client's name, which a final report keeps as it was when it was made. */
  client: string;
  month: string;
  /** Whether the month is over and nothing in it changes any more. */
  final: boolean;
  actions: ReportedAction[];
  /** The communities something was done in, once any of it was ordinary: how much, against how many ordinary interactions the user wants before each sales reply. That is null for a report from before it was kept. */
  communities: (DoneCount & { id: string; name: string; ratio: number | null })[];
}

/** The group a post's address names, such as r/pools on Reddit; null for one in none, also on a site that is one community itself. */
export function groupOf(url: string): string | null {
  const key = communityKey({ url, site: '' });
  return key?.includes('/') ? communityOf(key).name : null;
}

/** The communities whose finds come from a free source, by their keys. */
const FREE_SITES: Partial<Record<string, FreeSourceId>> = { 'bsky.app': 'bluesky', 'news.ycombinator.com': 'hackernews' };

/** The site an ordinary post is on, called as finds call it, or by its address when they have no name for it. */
function siteName(link: string): string {
  const url = new URL(link);
  const site = siteOf(url, SITE_IDS);
  if (site !== null && site !== 'web') return site;
  // Ordinary posts are only ever looked for in communities, so one on no site known here is on a Mastodon server, which goes by its address.
  const key = communityKey({ url: link, site: 'mastodon' });
  if (key === url.hostname && communityOf(key).name === key) return 'mastodon';
  return FREE_SITES[key ?? ''] ?? url.hostname.replace(/^www\./, '');
}

/** What was done for a client in a month, in order, and in which communities; `ratios` are those kept with a final report, and undefined takes the ones set now. */
async function doneIn(db: Queryable, clientId: string, month: string, ratios: Record<string, number> | null | undefined): Promise<Pick<Report, 'actions' | 'communities'>> {
  const inMonth = and(eq(actions.clientId, clientId), sql`date_trunc('month', ${actions.day})::date = ${firstOf(month)}`);
  // Drizzle takes a joined row whose first field is null for one that is not there, so a field that never is comes first.
  const rows = await db
    .select({ id: actions.id, day: sql<string>`${actions.day}`, type: actions.type, ownUrl: actions.ownUrl, find: { url: finds.url, site: finds.site, title: finds.title }, scored: findScores.summary, post: { url: communityPosts.url, title: communityPosts.title, summary: communityPosts.summary } })
    .from(actions)
    .leftJoin(finds, eq(finds.id, actions.findId))
    .leftJoin(findScores, and(eq(findScores.workspaceId, actions.workspaceId), eq(findScores.findId, actions.findId)))
    .leftJoin(communityPosts, and(eq(communityPosts.workspaceId, actions.workspaceId), eq(communityPosts.id, actions.postId)))
    .where(inMonth)
    .orderBy(asc(actions.doneAt), asc(actions.id));
  const done = rows.map(({ find, scored, post, ...row }) => {
    const { title, summary, url, site } = find ? { ...find, summary: scored! } : { ...post!, site: siteName(post!.url) };
    return { ...row, sales: find !== null, site, title: title ?? summary, url, community: groupOf(url) };
  });
  if (done.every(({ sales }) => sales)) return { actions: done, communities: [] };
  const places = await db
    .select({ id: communities.id, key: communities.key, ratio: communities.ratio, ...counted })
    .from(actions)
    .leftJoin(workspaceFinds, and(eq(workspaceFinds.workspaceId, actions.workspaceId), eq(workspaceFinds.findId, actions.findId)))
    .leftJoin(communityPosts, and(eq(communityPosts.workspaceId, actions.workspaceId), eq(communityPosts.id, actions.postId)))
    .innerJoin(communities, eq(communities.id, sql`coalesce(${workspaceFinds.communityId}, ${communityPosts.communityId})`))
    .where(inMonth)
    .groupBy(communities.id)
    .orderBy(asc(communities.key));
  return { actions: done, communities: places.map(({ key, ratio, ...place }) => ({ ...place, name: communityOf(key).name, ratio: ratios === undefined ? ratio : (ratios?.[place.id] ?? null) })) };
}

/** A month of a workspace's client. */
export interface ClientMonth {
  workspaceId: string;
  clientId: string;
  month: string;
}

/** What was done for a workspace's client in a month, with the key of the link that shares it, or null when the workspace has no such client or nothing was done then. */
export async function reportOf(db: Queryable, logger: Logger, { workspaceId, clientId, month }: ClientMonth): Promise<(Report & { shareKey: string | null }) | null> {
  const [client] = await db
    .select({ name: clients.name, madeAs: clientReports.clientName, ratios: clientReports.ratios, shareKey: clientReports.shareKey })
    .from(clients)
    .leftJoin(clientReports, and(eq(clientReports.clientId, clients.id), eq(clientReports.month, firstOf(month))))
    .where(and(eq(clients.id, clientId), eq(clients.workspaceId, workspaceId)));
  const done = client ? await doneIn(db, clientId, month, client.madeAs === null ? undefined : client.ratios) : null;
  logger.debug({ workspaceId, clientId, month, found: client !== undefined, actions: done?.actions.length }, 'Report of a client read');
  return client && done && done.actions.length > 0 ? { client: client.madeAs ?? client.name, month, final: client.madeAs !== null, shareKey: client.shareKey, ...done } : null;
}

/** The report a shared link shows, or null when no report is shared by it. The logs never hold the key. */
export async function sharedReport(db: Queryable, logger: Logger, shareKey: string): Promise<Report | null> {
  const [report] = await db.select({ clientId: clientReports.clientId, client: clientReports.clientName, month: clientReports.month, ratios: clientReports.ratios }).from(clientReports).where(eq(clientReports.shareKey, shareKey));
  logger.debug({ clientId: report?.clientId, month: report?.month, found: report !== undefined }, 'Shared report read');
  if (!report) return null;
  const month = monthOf(report.month);
  return { client: report.client, month, final: true, ...(await doneIn(db, report.clientId, month, report.ratios)) };
}

/** Turns the link that shares a final report of a workspace's client on or off. One turned off never works again. False when there is no such report. */
export async function shareReport(db: Database, logger: Logger, { workspaceId, clientId, month }: ClientMonth, on: boolean): Promise<boolean> {
  const own = db.select({ id: clients.id }).from(clients).where(and(eq(clients.id, clientId), eq(clients.workspaceId, workspaceId)));
  const rows = await db
    .update(clientReports)
    .set({ shareKey: on ? sql`coalesce(${clientReports.shareKey}, ${randomUUID()}::uuid)` : null })
    .where(and(eq(clientReports.clientId, own), eq(clientReports.month, firstOf(month))))
    .returning({ month: clientReports.month });
  logger.debug({ workspaceId, clientId, month, on, found: rows.length > 0 }, 'Report sharing set');
  return rows.length > 0;
}
