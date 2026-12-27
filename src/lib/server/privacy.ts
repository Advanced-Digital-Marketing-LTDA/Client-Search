import { and, asc, eq, gte, inArray, isNotNull, isNull, or, sql, getTableColumns } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { AlertChannel } from './alerts/record.js';
import { recordEvent } from './auth/audit.js';
import { consumeEmailToken, issueEmailToken, revokeEmailTokens } from './auth/email-tokens.js';
import type { AuthDeps } from './auth/flows.js';
import { endAllSessions, type Session } from './auth/sessions.js';
import { findUserByEmail, lockUser, type User } from './auth/users.js';
import { queueEndOfBilling } from './billing/end.js';
import type { Queryable } from './db/client.js';
import { single } from './db/rows.js';
import { accessLogs, actions, billingAccounts, businesses, businessProfiles, checkouts, clientDays, clientReports, clients, clientTasks, communities, communityPosts, creditEntries, emailTokens, findRatings, finds, findScores, mapSearches, mapSightings, mapWatches, memberships, notificationBusinesses, notificationFinds, notifications, openings, passkeys, pushDevices, providerKeys, recoveryCodes, replyIdeas, searches, searchUsageDays, securityEvents, sessions, telegramChats, topUps, totpCredentials, usageDays, users, websiteChecks, workspaceBusinesses, workspaceFinds, workspaces } from './db/schema.js';
import { changeEmailMessage, emailChangedMessage, emailInUseMessage, linkTo } from './mail/messages.js';

/** Where the link to confirm a new email address leads. */
export const CONFIRM_EMAIL_PATH = '/confirm-email';

export const workspaceName = z.string().trim().min(1, 'Give the workspace a name.').max(80, 'Keep the name to 80 characters or fewer.');

/** Ids of the workspaces the user owns. */
async function ownedWorkspaces(db: Queryable, userId: string): Promise<string[]> {
  const rows = await db
    .select({ id: memberships.workspaceId })
    .from(memberships)
    .where(and(eq(memberships.userId, userId), eq(memberships.role, 'owner')));
  return rows.map(row => row.id);
}

/** When the account got its current address: its last email change, or its creation if it never changed. */
async function addressHeldSince(db: Queryable, user: User): Promise<Date> {
  // An aggregate without grouping always returns one row.
  const { at } = single(
    await db
      .select({ at: sql<Date | null>`max(${securityEvents.createdAt})`.mapWith(securityEvents.createdAt) })
      .from(securityEvents)
      .where(and(eq(securityEvents.userId, user.id), eq(securityEvents.event, 'email_changed'), eq(securityEvents.succeeded, true)))
  );
  return at ?? user.createdAt;
}

/** The rows of one workspace, without the workspace's id. */
const rowsOf = <T extends { workspaceId: string }>(rows: readonly T[], workspaceId: string): Omit<T, 'workspaceId'>[] =>
  rows.filter(row => row.workspaceId === workspaceId).map(({ workspaceId: _workspace, ...rest }) => rest);

// A find can be told of once on each channel.
const [pushFinds, pushes] = [alias(notificationFinds, 'push_finds'), alias(notifications, 'pushes')];
const actionClients = alias(clients, 'action_clients');
const [telegramFinds, telegrams] = [alias(notificationFinds, 'telegram_finds'), alias(notifications, 'telegrams')];

/** The finds of the given workspaces, each with its score, its reply idea, when its user was told of it, the client and day it was a sales task for and what they did about it. */
const findsOf = (db: Queryable, workspaceIds: string[]) =>
  db
    .select({
      workspaceId: workspaceFinds.workspaceId,
      url: finds.url,
      site: finds.site,
      title: finds.title,
      snippet: finds.snippet,
      publishedAt: finds.publishedAt,
      firstSeenAt: finds.firstSeenAt,
      status: workspaceFinds.status,
      statusBeforeHidden: workspaceFinds.statusBeforeHidden,
      notes: workspaceFinds.notes,
      valueWonCents: workspaceFinds.valueWonCents,
      savedAt: workspaceFinds.savedAt,
      type: findScores.type,
      intent: findScores.intent,
      summary: findScores.summary,
      location: findScores.location,
      budget: findScores.budget,
      budgetAmount: findScores.budgetAmount,
      budgetUnit: findScores.budgetUnit,
      budgetCurrency: findScores.budgetCurrency,
      notIn: findScores.notIn,
      scoredAt: findScores.scoredAt,
      replyIdea: replyIdeas.text,
      replyIdeaWrittenAt: replyIdeas.writtenAt,
      emailedAt: notifications.sentAt,
      notifiedAt: pushes.sentAt,
      sentToTelegramAt: telegrams.sentAt,
      taskFor: clients.name,
      taskDay: clientTasks.day,
      doneAt: actions.doneAt,
      doneAs: actions.type,
      doneFor: actionClients.name,
      ownUrl: actions.ownUrl
    })
    .from(workspaceFinds)
    .innerJoin(finds, eq(finds.id, workspaceFinds.findId))
    .leftJoin(findScores, and(eq(findScores.workspaceId, workspaceFinds.workspaceId), eq(findScores.findId, workspaceFinds.findId)))
    .leftJoin(replyIdeas, and(eq(replyIdeas.workspaceId, workspaceFinds.workspaceId), eq(replyIdeas.findId, workspaceFinds.findId)))
    .leftJoin(notificationFinds, and(eq(notificationFinds.workspaceId, workspaceFinds.workspaceId), eq(notificationFinds.findId, workspaceFinds.findId), eq(notificationFinds.channel, 'email')))
    .leftJoin(notifications, eq(notifications.id, notificationFinds.notificationId))
    .leftJoin(pushFinds, and(eq(pushFinds.workspaceId, workspaceFinds.workspaceId), eq(pushFinds.findId, workspaceFinds.findId), eq(pushFinds.channel, 'push')))
    .leftJoin(pushes, eq(pushes.id, pushFinds.notificationId))
    .leftJoin(telegramFinds, and(eq(telegramFinds.workspaceId, workspaceFinds.workspaceId), eq(telegramFinds.findId, workspaceFinds.findId), eq(telegramFinds.channel, 'telegram')))
    .leftJoin(telegrams, eq(telegrams.id, telegramFinds.notificationId))
    .leftJoin(clientTasks, and(eq(clientTasks.workspaceId, workspaceFinds.workspaceId), eq(clientTasks.findId, workspaceFinds.findId)))
    .leftJoin(clients, eq(clients.id, clientTasks.clientId))
    .leftJoin(actions, and(eq(actions.workspaceId, workspaceFinds.workspaceId), eq(actions.findId, workspaceFinds.findId)))
    .leftJoin(actionClients, eq(actionClients.id, actions.clientId))
    .where(inArray(workspaceFinds.workspaceId, workspaceIds))
    .orderBy(asc(finds.firstSeenAt));

/** The clients of these workspaces, the days they had tasks and their reports. */
async function clientsIn(db: Queryable, { workspaceIds }: { workspaceIds: string[] }) {
  const clientRows = await db
    .select({ workspaceId: clients.workspaceId, name: clients.name, tasksPerDay: clients.tasksPerDay, hour: clients.hour, timeZone: clients.timeZone, notify: clients.notify, email: clients.email, createdAt: clients.createdAt })
    .from(clients)
    .where(inArray(clients.workspaceId, workspaceIds))
    .orderBy(asc(clients.createdAt));
  const clientDayRows = await db
    .select({ workspaceId: clients.workspaceId, client: clients.name, day: clientDays.day, wanted: clientDays.wanted, picked: clientDays.picked })
    .from(clientDays)
    .innerJoin(clients, eq(clients.id, clientDays.clientId))
    .where(inArray(clients.workspaceId, workspaceIds))
    .orderBy(asc(clientDays.day), asc(clients.name));
  const reportRows = await db
    .select({ workspaceId: clients.workspaceId, client: clientReports.clientName, month: clientReports.month, createdAt: clientReports.createdAt, ratios: clientReports.ratios, shared: isNotNull(clientReports.shareKey).mapWith(Boolean) })
    .from(clientReports)
    .innerJoin(clients, eq(clients.id, clientReports.clientId))
    .where(inArray(clients.workspaceId, workspaceIds))
    .orderBy(asc(clientReports.month), asc(clientReports.clientName));
  return { clientRows, clientDayRows, reportRows };
}

/** The communities of these workspaces and their ordinary posts, with what was done about each. */
async function communitiesIn(db: Queryable, { workspaceIds }: { workspaceIds: string[] }) {
  const communityRows = await db
    .select({ id: communities.id, workspaceId: communities.workspaceId, community: communities.key, ordinaryBeforeEachReply: communities.ratio, topic: communities.topic, postsLookedForAt: communities.refreshedAt, createdAt: communities.createdAt })
    .from(communities)
    .where(inArray(communities.workspaceId, workspaceIds))
    .orderBy(asc(communities.key));
  const postRows = await db
    .select({ workspaceId: communityPosts.workspaceId, community: communities.key, url: communityPosts.url, title: communityPosts.title, summary: communityPosts.summary, publishedAt: communityPosts.publishedAt, foundAt: communityPosts.createdAt, dismissedAt: communityPosts.dismissedAt, doneAt: actions.doneAt, doneAs: actions.type, doneFor: clients.name, ownUrl: actions.ownUrl })
    .from(communityPosts)
    .innerJoin(communities, eq(communities.id, communityPosts.communityId))
    .leftJoin(actions, and(eq(actions.workspaceId, communityPosts.workspaceId), eq(actions.postId, communityPosts.id)))
    .leftJoin(clients, eq(clients.id, actions.clientId))
    .where(inArray(communityPosts.workspaceId, workspaceIds))
    .orderBy(asc(communityPosts.createdAt), asc(communityPosts.id));
  return { communityRows, postRows };
}

/** When a workspace was told of a business on a channel, or null. It can be told of once on each. */
const toldAt = (channel: AlertChannel) =>
  sql<Date | null>`(select ${notifications.sentAt} from ${notificationBusinesses} join ${notifications} on ${notifications.id} = ${notificationBusinesses.notificationId} where ${notificationBusinesses.workspaceId} = ${workspaceBusinesses.workspaceId} and ${notificationBusinesses.businessId} = ${workspaceBusinesses.businessId} and ${notificationBusinesses.channel} = ${channel})`.mapWith(notifications.sentAt);

/** The map searches of these workspaces with how each is watched and the ids of the businesses that saw, and the businesses on their lists with where each stands, which search brought it and when its user was told of it. */
async function mapsIn(db: Queryable, { workspaceIds }: { workspaceIds: string[] }) {
  const { source, kind, place, words, country, businessTypes } = mapSearches;
  const idsSeen = sql<string[]>`array(select ${mapSightings.sourceId} from ${mapSightings} where ${mapSightings.searchId} = ${mapSearches.id} order by ${mapSightings.sourceId})`;
  const mapSearchRows = await db
    .select({ workspaceId: mapSearches.workspaceId, source, kind, place, words, country, businessTypes, most: mapSearches.most, area: mapSearches.area, calls: mapSearches.calls, taken: mapSearches.taken, added: mapSearches.added, outcome: mapSearches.outcome, ranAt: mapSearches.ranAt, createdAt: mapSearches.createdAt, watchedSince: mapWatches.createdAt, mostNewADay: mapWatches.most, watchNotifiesSince: mapWatches.notifySince, watchEmailsSince: mapWatches.emailSince, idsSeen })
    .from(mapSearches)
    .leftJoin(mapWatches, eq(mapWatches.searchId, mapSearches.id))
    .where(inArray(mapSearches.workspaceId, workspaceIds))
    .orderBy(asc(mapSearches.createdAt));
  const { sourceId, name, category, address, city, phone, email, website, rating, reviews, closed, opening, fetchedAt } = businesses;
  const leadRows = await db
    .select({ workspaceId: workspaceBusinesses.workspaceId, source: businesses.source, sourceId, name, category, address, city, phone, email, website, rating, reviews, closed, opening, fetchedAt, status: workspaceBusinesses.status, kind, place, foundAt: workspaceBusinesses.createdAt, listedAt: workspaceBusinesses.listedAt, emailedAt: toldAt('email'), notifiedAt: toldAt('push'), sentToTelegramAt: toldAt('telegram') })
    .from(workspaceBusinesses)
    .innerJoin(businesses, eq(businesses.id, workspaceBusinesses.businessId))
    .leftJoin(mapSearches, and(eq(mapSearches.id, workspaceBusinesses.searchId), eq(mapSearches.workspaceId, workspaceBusinesses.workspaceId)))
    .where(inArray(workspaceBusinesses.workspaceId, workspaceIds))
    .orderBy(asc(workspaceBusinesses.createdAt), asc(businesses.id));
  const checkRows = await db
    .select({ workspaceId: websiteChecks.workspaceId, websites: websiteChecks.total, left: websiteChecks.remaining, taken: websiteChecks.taken, outcome: websiteChecks.outcome, createdAt: websiteChecks.createdAt })
    .from(websiteChecks)
    .where(inArray(websiteChecks.workspaceId, workspaceIds))
    .orderBy(asc(websiteChecks.createdAt), asc(websiteChecks.id));
  return { mapSearchRows, leadRows, checkRows };
}

/** The job openings on the lists of these workspaces, with the search that found each. */
async function openingsIn(db: Queryable, { workspaceIds }: { workspaceIds: string[] }) {
  const { key: _key, id: _id, searchId: _searchId, ...opening } = getTableColumns(openings);
  return await db
    .select({ ...opening, service: mapSearches.kind, place: mapSearches.place })
    .from(openings)
    .leftJoin(mapSearches, eq(mapSearches.id, openings.searchId))
    .where(inArray(openings.workspaceId, workspaceIds))
    .orderBy(asc(openings.createdAt), asc(openings.id));
}

/** The billing accounts and purchases of these workspaces. */
async function billingIn(db: Queryable, { ownedIds }: { ownedIds: string[] }) {
  const billingRows = await db.select().from(billingAccounts).where(inArray(billingAccounts.workspaceId, ownedIds));
  const checkoutRows = await db
    .select({ workspaceId: checkouts.workspaceId, product: checkouts.product, sessionId: checkouts.sessionId, startedAt: checkouts.startedAt, outcome: checkouts.outcome, closedAt: checkouts.closedAt })
    .from(checkouts)
    .where(inArray(checkouts.workspaceId, ownedIds))
    .orderBy(asc(checkouts.startedAt));
  const topUpRows = await db
    .select({ workspaceId: topUps.workspaceId, pack: topUps.pack, startedAt: topUps.startedAt, outcome: topUps.outcome, closedAt: topUps.closedAt })
    .from(topUps)
    .where(inArray(topUps.workspaceId, ownedIds))
    .orderBy(asc(topUps.startedAt));
  return { billingRows, checkoutRows, topUpRows };
}

/** The credits these workspaces got and spent, and what they used each day, on each engine and in each search. */
async function usageIn(db: Queryable, { workspaceIds }: { workspaceIds: string[] }) {
  const creditRows = await db
    .select({ workspaceId: creditEntries.workspaceId, amount: creditEntries.amount, reason: creditEntries.reason, expiresAt: creditEntries.expiresAt, createdAt: creditEntries.createdAt })
    .from(creditEntries)
    .where(inArray(creditEntries.workspaceId, workspaceIds))
    .orderBy(asc(creditEntries.createdAt), asc(creditEntries.id));
  const usageRows = await db
    .select({ workspaceId: usageDays.workspaceId, day: usageDays.day, provider: usageDays.provider, calls: usageDays.calls, postsFetched: usageDays.postsFetched, credits: usageDays.credits })
    .from(usageDays)
    .where(inArray(usageDays.workspaceId, workspaceIds))
    .orderBy(asc(usageDays.day), asc(usageDays.provider));
  const searchUsageRows = await db
    .select({ workspaceId: searches.workspaceId, search: searches.name, day: searchUsageDays.day, calls: searchUsageDays.calls, postsFetched: searchUsageDays.postsFetched, credits: searchUsageDays.credits })
    .from(searchUsageDays)
    .innerJoin(searches, eq(searches.id, searchUsageDays.searchId))
    .where(inArray(searches.workspaceId, workspaceIds))
    .orderBy(asc(searchUsageDays.day), asc(searches.createdAt));
  return { creditRows, usageRows, searchUsageRows };
}

/** The ratios kept with a report by the communities' keys rather than their ids. */
const byCommunity = (ratios: ReadonlyMap<string, number>, rows: readonly { id: string; community: string }[]) => Object.fromEntries(rows.filter(({ id }) => ratios.has(id)).map(({ id, community }) => [community, ratios.get(id)]));

/** The user's workspaces with what each holds. */
async function workspacesOf(db: Queryable, user: User) {
  const workspaceRows = await db
    .select({ id: workspaces.id, name: workspaces.name, role: memberships.role, createdAt: workspaces.createdAt, lifetimeAt: workspaces.lifetimeAt, previewedAt: workspaces.previewedAt, stealthSince: workspaces.stealthSince, claudeModels: workspaces.claudeModels, searchLanguage: workspaces.searchLanguage })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(eq(memberships.userId, user.id))
    .orderBy(asc(workspaces.createdAt));
  const workspaceIds = workspaceRows.map(row => row.id);
  const findRows = await findsOf(db, workspaceIds);
  const ratingRows = await db
    .select({ workspaceId: findRatings.workspaceId, search: searches.name, url: finds.url, relevant: findRatings.relevant, ratedAt: findRatings.ratedAt })
    .from(findRatings)
    .innerJoin(searches, eq(searches.id, findRatings.searchId))
    .innerJoin(finds, eq(finds.id, findRatings.findId))
    .where(inArray(findRatings.workspaceId, workspaceIds))
    .orderBy(asc(findRatings.ratedAt));
  // Only its owner sees a workspace's business profile, plan and purchases.
  const ownedIds = workspaceRows.filter(({ role }) => role === 'owner').map(({ id }) => id);
  const businessRows = await db
    .select({ workspaceId: businessProfiles.workspaceId, industry: businessProfiles.industry, services: businessProfiles.services, rates: businessProfiles.rates, area: businessProfiles.area, portfolio: businessProfiles.portfolio, updatedAt: businessProfiles.updatedAt })
    .from(businessProfiles)
    .where(inArray(businessProfiles.workspaceId, ownedIds));
  // Which providers each workspace saved a key for, and when; never the keys themselves.
  const keyRows = await db
    .select({ workspaceId: providerKeys.workspaceId, provider: providerKeys.provider, savedAt: providerKeys.savedAt })
    .from(providerKeys)
    .where(inArray(providerKeys.workspaceId, workspaceIds))
    .orderBy(asc(providerKeys.provider));
  const searchRows = await db
    .select({ workspaceId: searches.workspaceId, name: searches.name, language: searches.language, sells: searches.sells, offer: searches.offer, audience: searches.audience, painPoints: searches.painPoints, charges: searches.charges, minBudgets: searches.minBudgets, phrases: searches.phrases, rotates: searches.rotates, exclusions: searches.exclusions, routes: searches.routes, subreddits: searches.subreddits, lookBack: searches.lookBack, frequency: searches.frequency, minScore: searches.minScore, examples: searches.examples, createdAt: searches.createdAt, pausedAt: searches.pausedAt, emailFrequency: searches.emailFrequency, emailHour: searches.emailHour, emailWeekday: searches.emailWeekday, emailTimeZone: searches.emailTimeZone, emailSince: searches.emailSince, emailPausedAt: searches.emailPausedAt, notifySince: searches.notifySince, client: clients.name })
    .from(searches)
    .leftJoin(clients, eq(clients.id, searches.clientId))
    .where(inArray(searches.workspaceId, workspaceIds))
    .orderBy(asc(searches.createdAt));
  const { clientRows, clientDayRows, reportRows } = await clientsIn(db, { workspaceIds });
  const { communityRows, postRows } = await communitiesIn(db, { workspaceIds });
  const { mapSearchRows, leadRows, checkRows } = await mapsIn(db, { workspaceIds });
  const openingRows = await openingsIn(db, { workspaceIds });
  const { billingRows, checkoutRows, topUpRows } = await billingIn(db, { ownedIds });
  const { creditRows, usageRows, searchUsageRows } = await usageIn(db, { workspaceIds });
  return workspaceRows.map(workspace => ({
    ...workspace,
    business: rowsOf(businessRows, workspace.id)[0] ?? null,
    providerKeys: rowsOf(keyRows, workspace.id),
    searches: rowsOf(searchRows, workspace.id),
    clients: rowsOf(clientRows, workspace.id),
    clientDays: rowsOf(clientDayRows, workspace.id),
    clientReports: rowsOf(reportRows, workspace.id).map(({ ratios, ...report }) => ({ ...report, ordinaryBeforeEachReply: ratios && byCommunity(new Map(Object.entries(ratios)), communityRows) })),
    communities: rowsOf(communityRows, workspace.id).map(({ id: _id, ...community }) => community),
    ordinaryPosts: rowsOf(postRows, workspace.id),
    mapSearches: rowsOf(mapSearchRows, workspace.id),
    businesses: rowsOf(leadRows, workspace.id),
    jobOpenings: rowsOf(openingRows, workspace.id),
    websiteChecks: rowsOf(checkRows, workspace.id),
    finds: rowsOf(findRows, workspace.id),
    ratings: rowsOf(ratingRows, workspace.id),
    billing: rowsOf(billingRows, workspace.id)[0] ?? null,
    checkouts: rowsOf(checkoutRows, workspace.id),
    automaticTopUps: rowsOf(topUpRows, workspace.id),
    credits: rowsOf(creditRows, workspace.id),
    usage: rowsOf(usageRows, workspace.id),
    usageBySearch: rowsOf(searchUsageRows, workspace.id)
  }));
}

/** Everything ClientSearch holds about the user and their workspaces, as a copy they can keep or move (LGPD art. 18, II and V). */
export async function accountExport(deps: AuthDeps, user: User) {
  const { db } = deps;
  const held = await workspacesOf(db, user);
  const [telegramChat] = await db.select({ chatId: telegramChats.chatId, createdAt: telegramChats.createdAt, failedAt: telegramChats.failedAt, endedAt: telegramChats.endedAt }).from(telegramChats).where(eq(telegramChats.userId, user.id));
  const [totp] = await db.select({ confirmedAt: totpCredentials.confirmedAt, createdAt: totpCredentials.createdAt }).from(totpCredentials).where(eq(totpCredentials.userId, user.id));
  // A count without grouping always returns one row.
  const codes = single(
    await db
      .select({ unused: sql<number>`count(*) filter (where ${recoveryCodes.usedAt} is null)::int`, used: sql<number>`count(*) filter (where ${recoveryCodes.usedAt} is not null)::int` })
      .from(recoveryCodes)
      .where(eq(recoveryCodes.userId, user.id))
  );
  const result = {
    exportedAt: deps.now.toISOString(),
    account: {
      id: user.id,
      email: user.email,
      emailConfirmedAt: user.emailVerifiedAt,
      hasPassword: user.passwordHash !== null,
      termsVersion: user.legalVersion,
      termsAcceptedAt: user.legalAcceptedAt,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt
    },
    workspaces: held,
    sessions: await db.select({ stage: sessions.stage, createdAt: sessions.createdAt, expiresAt: sessions.expiresAt }).from(sessions).where(eq(sessions.userId, user.id)).orderBy(asc(sessions.createdAt)),
    notificationDevices: await db
      .select({ name: pushDevices.name, createdAt: pushDevices.createdAt, failedAt: pushDevices.failedAt, endedAt: pushDevices.endedAt })
      .from(pushDevices)
      .innerJoin(sessions, eq(sessions.id, pushDevices.sessionId))
      .where(eq(sessions.userId, user.id))
      .orderBy(asc(pushDevices.createdAt)),
    telegramChat: telegramChat ?? null,
    twoFactor: {
      authenticatorApp: totp ?? null,
      passkeys: await db.select({ name: passkeys.name, transports: passkeys.transports, createdAt: passkeys.createdAt, lastUsedAt: passkeys.lastUsedAt }).from(passkeys).where(eq(passkeys.userId, user.id)).orderBy(asc(passkeys.createdAt)),
      recoveryCodes: codes
    },
    securityLog: await db
      .select({ event: securityEvents.event, succeeded: securityEvents.succeeded, email: securityEvents.email, ip: securityEvents.ip, userAgent: securityEvents.userAgent, details: securityEvents.details, createdAt: securityEvents.createdAt })
      .from(securityEvents)
      // Some events, such as a paused sign-in, name only the address; those since the account got it are about it.
      // Older ones may belong to a deleted account that had the same address, whose events lose their user id.
      .where(or(eq(securityEvents.userId, user.id), and(isNull(securityEvents.userId), eq(securityEvents.email, user.email), gte(securityEvents.createdAt, await addressHeldSince(db, user)))))
      .orderBy(asc(securityEvents.id)),
    accessLog: await db.select({ ip: accessLogs.ip, method: accessLogs.method, route: accessLogs.route, createdAt: accessLogs.createdAt }).from(accessLogs).where(eq(accessLogs.userId, user.id)).orderBy(asc(accessLogs.id))
  };
  await recordEvent(db, deps.logger, deps.context, { event: 'data_exported', succeeded: true, userId: user.id, at: deps.now });
  deps.logger.debug({ userId: user.id, workspaces: held.length, finds: held.reduce((sum, workspace) => sum + workspace.finds.length, 0) }, 'Account data exported');
  return result;
}

export type AccountExport = Awaited<ReturnType<typeof accountExport>>;

/** Renames one workspace, only when the user owns it; any other workspace reads as not found. */
export async function renameWorkspace(deps: AuthDeps, user: User, workspaceId: string, name: string): Promise<boolean> {
  if (!(await ownedWorkspaces(deps.db, user.id)).includes(workspaceId)) {
    deps.logger.warn({ userId: user.id, workspaceId }, 'Workspace rename refused: the user does not own it');
    return false;
  }
  await deps.db.update(workspaces).set({ name }).where(eq(workspaces.id, workspaceId));
  await recordEvent(deps.db, deps.logger, deps.context, { event: 'workspace_renamed', succeeded: true, userId: user.id, details: { workspaceId }, at: deps.now });
  return true;
}

export type EmailChangeRequest = 'sent' | 'signed_out';

/**
 * Emails a link to the new address that moves the account there once it is opened. When the address already has an
 * account, it gets a note instead, so the answer is the same either way and reveals nothing. Sends nothing when the
 * session asking was signed out in the meantime.
 */
export async function requestEmailChange(deps: AuthDeps, current: { user: User; session: Pick<Session, 'id'> }, newEmail: string): Promise<EmailChangeRequest> {
  const { user } = current;
  const outcome = await deps.db.transaction(async tx => {
    // Runs one after another with other requests and with signing out everywhere, so only the newest link can work.
    await lockUser(tx, user.id);
    if ((await tx.select().from(sessions).where(eq(sessions.id, current.session.id))).length === 0) return { kind: 'signed_out' as const };
    // Only the newest request counts, so asking for any other address cancels a link sent to one typed by mistake.
    await revokeEmailTokens(tx, deps.logger, user.id, 'change_email');
    if (await findUserByEmail(tx, newEmail)) return { kind: 'in_use' as const };
    return { kind: 'link' as const, token: await issueEmailToken(tx, deps.logger, { purpose: 'change_email', email: newEmail, userId: user.id }, deps.now) };
  });
  if (outcome.kind === 'signed_out') {
    deps.logger.warn({ userId: user.id }, 'Email change refused: the session asking for it was signed out');
    await recordEvent(deps.db, deps.logger, deps.context, { event: 'email_change_requested', succeeded: false, userId: user.id, details: { reason: 'session signed out' }, at: deps.now });
    return 'signed_out';
  }
  if (outcome.kind === 'in_use') {
    await deps.mailer.send(emailInUseMessage(newEmail), 'email_in_use');
    await recordEvent(deps.db, deps.logger, deps.context, { event: 'email_change_requested', succeeded: false, userId: user.id, details: { reason: 'new email already has an account' }, at: deps.now });
    return 'sent';
  }
  await deps.mailer.send(changeEmailMessage(newEmail, linkTo(deps.origin, CONFIRM_EMAIL_PATH, outcome.token)), 'change_email');
  await recordEvent(deps.db, deps.logger, deps.context, { event: 'email_change_requested', succeeded: true, userId: user.id, at: deps.now });
  return 'sent';
}

export type EmailChange = 'changed' | 'invalid' | 'taken';

/**
 * Sets the account's email, or returns false when another account has the address, including one that took it a moment
 * ago, such as when two links to it are opened at once. A savepoint keeps the outer transaction usable, so the link is
 * still spent.
 */
async function moveEmail(tx: Queryable, deps: AuthDeps, userId: string, email: string): Promise<boolean> {
  try {
    await tx.transaction(inner => inner.update(users).set({ email, emailVerifiedAt: deps.now, updatedAt: deps.now }).where(eq(users.id, userId)));
    return true;
  } catch (err) {
    // Stryker disable next-line OptionalChaining: drizzle wraps every failed query with the driver error as its cause, so an error without one is unreachable here.
    if ((err as { cause?: { constraint?: unknown } }).cause?.constraint !== 'users_email_unique') throw err;
    deps.logger.warn({ err, userId }, 'Email change refused: the new address already has an account');
    return false;
  }
}

/** Moves the account to the address the link was sent to, signs out every device, and tells the old address. */
export async function confirmEmailChange(deps: AuthDeps, token: string): Promise<EmailChange> {
  const outcome = await deps.db.transaction(async tx => {
    const link = await consumeEmailToken(tx, deps.logger, token, 'change_email', deps.now);
    if (!link?.userId) return { kind: 'invalid' as const };
    // The link's user exists: deleting a user deletes their links.
    const before = single(await tx.select({ email: users.email }).from(users).where(eq(users.id, link.userId)));
    if (!(await moveEmail(tx, deps, link.userId, link.email))) return { kind: 'taken' as const, userId: link.userId };
    await endAllSessions(tx, deps.logger, link.userId);
    // Links sent to the old address, such as a password reset, would otherwise still reach the account.
    await revokeEmailTokens(tx, deps.logger, link.userId);
    await recordEvent(tx, deps.logger, deps.context, { event: 'email_changed', succeeded: true, userId: link.userId, email: link.email, at: deps.now });
    // Sent before the change commits: if the old address can't be told, nothing changes and the link still works.
    await deps.mailer.send(emailChangedMessage(before.email, link.email), 'email_changed');
    return { kind: 'changed' as const, userId: link.userId };
  });
  if (outcome.kind === 'invalid') {
    await recordEvent(deps.db, deps.logger, deps.context, { event: 'email_changed', succeeded: false, details: { reason: 'link invalid, used or expired' }, at: deps.now });
    return 'invalid';
  }
  if (outcome.kind === 'taken') {
    await recordEvent(deps.db, deps.logger, deps.context, { event: 'email_changed', succeeded: false, userId: outcome.userId, details: { reason: 'new email already has an account' }, at: deps.now });
    return 'taken';
  }
  deps.logger.info({ userId: outcome.userId }, 'Account email changed');
  return 'changed';
}

/**
 * Deletes the account and everything in it: the workspaces this user owns, with their finds, and every sign-in record.
 * The access log and the security log keep their entries until the retention sweep removes them.
 */
export async function deleteAccount(deps: AuthDeps, user: User): Promise<{ workspaces: number }> {
  const deleted = await deps.db.transaction(async tx => {
    // Locks the account before its links, the order opening a link takes, so the two cannot deadlock.
    await lockUser(tx, user.id);
    const ids = await ownedWorkspaces(tx, user.id);
    await queueEndOfBilling(tx, deps.logger, ids, deps.now);
    await tx.delete(workspaces).where(inArray(workspaces.id, ids));
    await tx.delete(emailTokens).where(eq(emailTokens.email, user.email));
    const gone = await tx.delete(users).where(eq(users.id, user.id)).returning({ id: users.id });
    if (gone.length === 0) throw new Error(`Account deletion found no user ${user.id}`);
    // The user row is gone, so the entry keeps the id in its details, to match the access log entries that remain.
    await recordEvent(tx, deps.logger, deps.context, { event: 'account_deleted', succeeded: true, email: user.email, details: { userId: user.id, workspaces: ids.length }, at: deps.now });
    return ids.length;
  });
  deps.logger.info({ userId: user.id, workspaces: deleted }, 'Account deleted');
  return { workspaces: deleted };
}
