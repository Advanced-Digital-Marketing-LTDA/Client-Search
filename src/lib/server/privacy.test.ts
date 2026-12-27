import { randomUUID } from 'node:crypto';
import * as fc from 'fast-check';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ClaudeModels } from './ai/models.js';
import { saveDevice } from './alerts/devices.js';
import { EMAIL_TOKEN_LIFETIME_MS, issueEmailToken, revokeEmailTokens } from './auth/email-tokens.js';
import { resetPassword } from './auth/flows.js';
import { createSession, endAllSessions, readSession } from './auth/sessions.js';
import { hashToken } from './auth/tokens.js';
import { createUser, findUserByEmail, type User } from './auth/users.js';
import { END_BILLING_JOB } from './billing/end.js';
import { saveBusiness } from './business.js';
import { single } from './db/rows.js';
import { accessLogs, actions, billingAccounts, checkouts, clientDays, clientReports, clients, clientTasks, communities, communityPosts, creditEntries, emailTokens, finds, findScores, jobs, mapSightings, memberships, notificationBusinesses, notificationFinds, notifications, openings, passkeys, providerKeys, recoveryCodes, replyIdeas, searches, searchUsageDays, securityEvents, sessions, telegramChats, topUps, totpCredentials, usageDays, users, websiteChecks, workspaceBusinesses, workspaceFinds, workspaces } from './db/schema.js';
import { acceptTerms, LEGAL_VERSION } from './legal.js';
import { accountExport, confirmEmailChange, deleteAccount, renameWorkspace, requestEmailChange, workspaceName } from './privacy.js';
import { rateFind } from './runner/scoring.js';
import { saveSearch } from './runner/searches.js';
import { newOwner } from './testing/alerts.js';
import { authDeps, CONTEXT, uniqueEmail } from './testing/auth.js';
import { newLead, newMapSearch, newWatch } from './testing/businesses.js';
import { addPost, joinAt } from './testing/communities.js';
import { appConnection } from './testing/database.js';
import { openAccountLock, untilBlockedOrDone } from './testing/locks.js';
import { newFind, newWorkspace } from './testing/finds.js';
import { captureLogs } from './testing/log-capture.js';
import { newPushBrowser } from './testing/push-browser.js';
import { linkIn, startMailCatcher, type MailCatcher } from './testing/mail-catcher.js';

const connection = appConnection();
const { db } = connection;
/** A pool of its own for watching lock waits, so it never queues behind the connections a test holds. */
const observer = appConnection();
let catcher: MailCatcher;
beforeAll(async () => {
  catcher = await startMailCatcher();
});
afterAll(async () => {
  await catcher.close();
  await connection.pool.end();
  await observer.pool.end();
});

const deps = (logs = captureLogs(), now = new Date()) => authDeps(db, logs, catcher, now);
const newUser = (email = uniqueEmail()) => createUser(db, captureLogs().logger, { email, passwordHash: null, verified: true }, new Date());
/** The user with a live signed-in session, as a request to change the email would carry. */
const signedInAs = async (user: User) => ({ user, session: (await createSession(db, captureLogs().logger, user.id, 'signed_in', new Date())).session });
const workspaceOf = async (user: User) => (await db.select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)))[0]!.id;
const eventsOf = (userId: string, event: string) =>
  db
    .select()
    .from(securityEvents)
    .where(and(eq(securityEvents.userId, userId), eq(securityEvents.event, event)));
const changeLink = async (email: string) => String(linkIn(await catcher.waitFor(email, 'Confirm your new email for ClientSearch'), '/confirm-email').searchParams.get('token'));

describe('workspaceName', () => {
  it('keeps a trimmed name of 1 to 80 characters and names the problem otherwise', async () => {
    await fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 80 }).filter(value => value.trim() === value && value !== ''), name => {
        expect(workspaceName.parse(` ${name} `)).toBe(name);
      })
    );
    expect(workspaceName.safeParse('   ').error?.issues[0]?.message).toBe('Give the workspace a name.');
    expect(workspaceName.safeParse('x'.repeat(81)).error?.issues[0]?.message).toBe('Keep the name to 80 characters or fewer.');
    expect(workspaceName.parse('x'.repeat(80))).toBe('x'.repeat(80));
  });
});

/** Gives a workspace a plan with its credits, a purchase and an automatic top-up, and `elsewhere` its own, and returns those of the first but the credits. */
async function billed({ workspaceId, elsewhere, granted, now }: { workspaceId: string; elsewhere: string; granted: Date; now: Date }) {
  const billing = { customerId: `cus_${randomUUID()}`, subscriptionId: `sub_${randomUUID()}`, subscriptionStatus: 'active', renewsAt: now, endsAt: null, topUpPack: 'credits_5000', topUpBelow: 50, topUpMost: 2, topUpSince: now, createdAt: granted } as const;
  const bought = { product: 'credits_1500', sessionId: `cs_${randomUUID()}`, startedAt: granted, outcome: 'paid', closedAt: now } as const;
  const toppedUp = { pack: 'credits_5000', startedAt: granted, outcome: 'paid', closedAt: now } as const;
  await db.insert(billingAccounts).values([{ workspaceId, ...billing }, { workspaceId: elsewhere, customerId: `cus_${randomUUID()}` }]);
  await db.insert(checkouts).values([{ workspaceId, ...bought }, { workspaceId: elsewhere, product: 'monthly', startedAt: granted }]);
  await db.insert(topUps).values([{ workspaceId, ...toppedUp }, { workspaceId: elsewhere, pack: 'credits_1500', startedAt: granted, outcome: 'failed', closedAt: now }]);
  await db.insert(creditEntries).values([
    { workspaceId, amount: 2000, reason: 'monthly plan', expiresAt: now, chargedBefore: 0, createdAt: granted },
    { workspaceId, amount: -1, reason: 'search run', createdAt: now }
  ]);
  return { billing, bought, toppedUp };
}

/** Counts a day of searches on an engine and on the search, and more of them in another workspace, and returns those of the first as its export holds them. */
async function counted({ workspaceId, searchId, elsewhere }: { workspaceId: string; searchId: string; elsewhere: string }) {
  const used = { day: '2026-12-21', calls: 1, postsFetched: 0, credits: 1 };
  const theirs = single(await db.select({ id: searches.id }).from(searches).where(eq(searches.workspaceId, elsewhere)));
  await db.insert(usageDays).values([{ workspaceId, provider: 'perplexity', ...used }, { workspaceId: elsewhere, provider: 'perplexity', ...used, calls: 7 }]);
  await db.insert(searchUsageDays).values([{ searchId, ...used }, { searchId: theirs.id, ...used, calls: 7 }]);
  return { usage: [{ provider: 'perplexity', ...used }], usageBySearch: [{ search: 'Pools', ...used }] };
}

/** Gives another workspace the same finds, whose scores, ideas and ratings there are not the account's, and returns its id. */
async function scoredElsewhere(findIds: string[], score: Pick<typeof findScores.$inferInsert, 'type' | 'intent' | 'scoredAt'>, now: Date) {
  const { id: workspaceId } = await newWorkspace(db);
  const { id: searchId } = single(await db.insert(searches).values({ workspaceId, name: 'Theirs', phrases: ['pool'], exclusions: [], routes: [], lookBack: '24h', frequency: '1h', pausedAt: now }).returning({ id: searches.id }));
  for (const findId of findIds) {
    await db.insert(workspaceFinds).values({ workspaceId, findId });
    await db.insert(findScores).values({ workspaceId, findId, ...score, summary: 'Theirs.' });
    await db.insert(replyIdeas).values({ workspaceId, findId, text: 'Theirs.', startedAt: now, writtenAt: now });
    await rateFind(db, captureLogs().logger, workspaceId, { searchId, findId, relevant: false }, now);
  }
  return workspaceId;
}

/** Turns on stealth mode for a workspace that has two communities and marked an ordinary post done, and gives `elsewhere` a community and a post of its own. */
async function answeredIn({ workspaceId, elsewhere, used, now }: { workspaceId: string; elsewhere: string; used: Date; now: Date }) {
  const join = async (of: string, key: string, set: Partial<typeof communities.$inferInsert>) => single(await db.insert(communities).values({ workspaceId: of, key, ratio: 5, createdAt: now, ...set }).returning({ id: communities.id })).id;
  await join(workspaceId, 'x.com', {});
  const pools = await join(workspaceId, 'reddit.com/r/pools', { ratio: 12, topic: 'pool care', refreshedAt: used });
  const theirs = await join(elsewhere, 'quora.com', {});
  const ordinary = { url: 'https://www.reddit.com/r/pools/comments/9', title: 'Green water', summary: 'Asks why the water is green.', publishedAt: used, createdAt: now, urlHash: 'a' };
  const answered = single(await db.insert(communityPosts).values({ ...ordinary, workspaceId, communityId: pools }).returning({ id: communityPosts.id }));
  await db.insert(communityPosts).values({ ...ordinary, title: 'Theirs', workspaceId: elsewhere, communityId: theirs });
  await db.insert(actions).values({ workspaceId, postId: answered.id, type: 'comment', doneAt: used, ownUrl: 'https://www.reddit.com/r/pools/comments/9/mine' });
  await db.update(workspaces).set({ stealthSince: used, claudeModels: PICKED, searchLanguage: 'es' }).where(eq(workspaces.id, workspaceId));
}

/** Gives both workspaces map searches, businesses and a check of websites, the first one businesses of each source, and returns what the first one's copy says of its own. */
async function mapped({ workspaceId, elsewhere, now }: { workspaceId: string; elsewhere: string; now: Date }) {
  const foundAt = new Date(now.getTime() + 1_000);
  const run = { area: 'Austin, TX, USA', calls: 1, taken: 40, added: 1, outcome: 'done', ranAt: now } as const;
  const about = { name: 'Joe’s', category: 'Plumber', address: '1 A St', phone: '+1 512', city: 'Austin', email: 'joe@a.example', website: 'https://facebook.com/joe', rating: 4.5, reviews: 9, closed: false, opening: true, fetchedAt: now } as const;
  const search = await newMapSearch(db, workspaceId, { ...run, source: 'instagram', words: ['pipes'], country: 'us', createdAt: now });
  const onMap = await newMapSearch(db, workspaceId, { ...run, createdAt: new Date(now.getTime() + 1_000) });
  const lead = { ...about, source: 'instagram', websiteKind: 'page' } as const;
  const { id: businessId, sourceId } = await newLead(db, workspaceId, lead, { searchId: search.id, status: 'contacted', createdAt: now, listedAt: now });
  await newWatch(db, search, { most: 25, createdAt: now, notifySince: now, emailSince: foundAt });
  await db.insert(mapSightings).values(['seen-b', 'seen-a'].map(sourceId => ({ searchId: search.id, sourceId })));
  const toldAt = { email: new Date(now.getTime() + 2_000), push: new Date(now.getTime() + 3_000), telegram: new Date(now.getTime() + 4_000) };
  for (const [channel, sentAt] of Object.entries(toldAt) as ['email' | 'push' | 'telegram', Date][]) {
    const { id: notificationId } = single(await db.insert(notifications).values({ workspaceId, watchId: search.id, channel, attemptedAt: sentAt, sentAt }).returning({ id: notifications.id }));
    await db.insert(notificationBusinesses).values({ workspaceId, businessId, channel, notificationId });
  }
  // Another workspace that has the same business was told of it at another time.
  await db.insert(workspaceBusinesses).values({ workspaceId: elsewhere, businessId });
  const { id: toldElsewhere } = single(await db.insert(notifications).values({ workspaceId: elsewhere, channel: 'email', attemptedAt: now, sentAt: now }).returning({ id: notifications.id }));
  await db.insert(notificationBusinesses).values({ workspaceId: elsewhere, businessId, channel: 'email', notificationId: toldElsewhere });
  const { id: theirs } = await newMapSearch(db, elsewhere);
  await newLead(db, elsewhere, { name: 'Theirs' }, { searchId: theirs });
  // What another workspace searched for stays out of the copy, even beside a business of this one.
  const stray = await newLead(db, workspaceId, { ...lead, source: 'google' }, { searchId: theirs, createdAt: foundAt });
  const check = { taken: 1, outcome: 'failed', createdAt: now } as const;
  for (const [owner, left] of [[workspaceId, 'https://a.example/'], [elsewhere, 'https://b.example/']] as const) await db.insert(websiteChecks).values({ ...check, workspaceId: owner, total: 2, remaining: [left], progressedAt: now });
  const asked = { kind: 'plumbers', place: 'Austin, TX' };
  const opening = { title: 'Freelance plumber', company: 'Bright Dental', location: 'Austin, TX', url: 'https://jobs.example/1', board: 'Jobs', hires: ['freelancer' as const], business: 'dental clinic', pay: '$60', summary: 'Pipes.', postedAt: now, status: 'contacted' as const, createdAt: now, seenAt: foundAt };
  const forJobs = await newMapSearch(db, workspaceId, { ...run, source: 'jobs', words: ['plumber jobs'], country: 'us', businessTypes: ['dental clinic'], createdAt: new Date(now.getTime() + 2_000) });
  await db.insert(openings).values([{ ...opening, workspaceId, searchId: forJobs.id, key: 'k' }, { ...opening, workspaceId, key: 'searchless', createdAt: foundAt }, { ...opening, workspaceId: elsewhere, key: 'k' }]);
  return {
    mapSearches: [{ ...asked, source: 'instagram', words: ['pipes'], country: 'us', businessTypes: null, most: 100, ...run, createdAt: now, watchedSince: now, mostNewADay: 25, watchNotifiesSince: now, watchEmailsSince: foundAt, idsSeen: ['seen-a', 'seen-b'] }, { ...asked, source: 'google', words: null, country: null, businessTypes: null, most: 100, ...run, createdAt: onMap.createdAt, watchedSince: null, mostNewADay: null, watchNotifiesSince: null, watchEmailsSince: null, idsSeen: [] }, { ...asked, source: 'jobs', words: ['plumber jobs'], country: 'us', businessTypes: ['dental clinic'], most: 100, ...run, createdAt: forJobs.createdAt, watchedSince: null, mostNewADay: null, watchNotifiesSince: null, watchEmailsSince: null, idsSeen: [] }],
    businesses: [{ ...about, source: 'instagram', sourceId, status: 'contacted', ...asked, foundAt: now, listedAt: now, emailedAt: toldAt.email, notifiedAt: toldAt.push, sentToTelegramAt: toldAt.telegram }, { ...about, source: 'google', sourceId: stray.sourceId, status: 'new', kind: null, place: null, foundAt, listedAt: null, emailedAt: null, notifiedAt: null, sentToTelegramAt: null }],
    jobOpenings: [{ ...opening, service: 'plumbers', place: 'Austin, TX' }, { ...opening, createdAt: foundAt, service: null, place: null }],
    websiteChecks: [{ ...check, websites: 2, left: ['https://a.example/'] }]
  };
}

/** The models the workspace's owner picked. */
const PICKED: ClaudeModels = { reading: { model: 'claude-sonnet-5-6', effort: 'medium' }, writing: { model: 'claude-haiku-5-5', effort: 'low' } };

/** Records messages that told both workspaces of the find on every channel, and returns when the first one's email and Telegram message were sent; its notification was at `used`. */
async function told({ workspaceId, elsewhere, findId, used, now }: { workspaceId: string; elsewhere: string; findId: string; used: Date; now: Date }) {
  const [emailed, telegrammed] = [new Date(now.getTime() - 1_000), new Date(now.getTime() - 2_000)];
  const theirs = (['email', 'push', 'telegram'] as const).map(channel => ({ to: elsewhere, channel, sentAt: now }));
  for (const { to, channel, sentAt } of [{ to: workspaceId, channel: 'email', sentAt: emailed }, { to: workspaceId, channel: 'push', sentAt: used }, { to: workspaceId, channel: 'telegram', sentAt: telegrammed }, ...theirs] as const) {
    const { id: notificationId } = single(await db.insert(notifications).values({ workspaceId: to, channel, attemptedAt: sentAt, sentAt }).returning({ id: notifications.id }));
    await db.insert(notificationFinds).values({ workspaceId: to, findId, channel, notificationId });
  }
  return { emailed, telegrammed };
}

describe('accountExport', () => {
  it('holds the account, its workspaces with their finds, sessions, second factors and logs, and none of the secrets', async () => {
    const user = await newUser();
    // An hour after the account was made: email-only events count from the account's creation.
    const now = new Date(user.createdAt.getTime() + 60 * 60 * 1000);
    await acceptTerms(db, captureLogs().logger, CONTEXT, user.id, now);
    const workspaceId = await workspaceOf(user);
    const find = await newFind(db);
    await db.insert(workspaceFinds).values({ workspaceId, findId: find.id, status: 'won', notes: 'Called them', valueWonCents: 120_000, savedAt: now });
    const session = await createSession(db, captureLogs().logger, user.id, 'signed_in', now);
    await db.insert(totpCredentials).values({ userId: user.id, secret: Buffer.from('totp-secret-bytes'), confirmedAt: now, createdAt: now });
    const used = new Date(now.getTime() - 30 * 60 * 1000);
    await db.insert(passkeys).values({ id: `key-${user.id}`, userId: user.id, name: 'Laptop', publicKey: Buffer.from('public'), counter: 0, transports: ['internal'], createdAt: now, lastUsedAt: used });
    await db.insert(recoveryCodes).values([{ userId: user.id, codeHash: `${user.id}-a`.padEnd(64, '0') }, { userId: user.id, codeHash: `${user.id}-b`.padEnd(64, '0'), usedAt: now }]);
    await db.insert(accessLogs).values({ userId: user.id, ip: '203.0.113.9', method: 'GET', route: '/app', createdAt: now });
    await db.insert(providerKeys).values({ workspaceId, provider: 'brave', sealed: Buffer.from('sealed-key-bytes'), savedAt: now });
    const searchId = await saveSearch(db, captureLogs().logger, { mode: 'hosted', appKeys: { perplexity: { apiKey: 'pplx-app' }, anthropic: { apiKey: 'claude-app' } }, sealKey: Buffer.alloc(32) }, workspaceId, { name: 'Pools', language: 'es', sells: 'product', offer: 'Custom pools', audience: 'Homeowners', painPoints: ['no builder calls back'], charges: 'monthly', minBudgets: [{ amount: 100, currency: 'EUR', unit: 'month' }], phrases: ['need a pool builder'], rotates: true, exclusions: ['for hire'], routes: [{ provider: 'perplexity', sites: ['reddit'] }], subreddits: ['localseo'], lookBack: '24h', frequency: '1h', examples: [{ title: 'Pool wanted', summary: 'Wants a pool.', relevant: true }] }, now);
    // Paused, so the runner's tests, which dispatch every search due by their own dates, leave it alone.
    const emails = { emailFrequency: '7d', emailHour: 9, emailWeekday: 1, emailTimeZone: 'UTC', emailSince: now, emailPausedAt: now, notifySince: now } as const;
    await db.update(searches).set({ pausedAt: now, ...emails, emailNextAt: now }).where(eq(searches.id, searchId));
    const [saved] = await db.select({ id: searches.id, createdAt: searches.createdAt }).from(searches).where(eq(searches.id, searchId));
    const unscored = await newFind(db);
    await db.insert(workspaceFinds).values({ workspaceId, findId: unscored.id, status: 'hidden', statusBeforeHidden: 'contacted' });
    await db.update(finds).set({ firstSeenAt: new Date(find.firstSeenAt.getTime() + 1_000) }).where(eq(finds.id, unscored.id));
    const score = { type: 'request', intent: 85, summary: 'Wants a pool.', location: 'Austin', budget: '$50,000', budgetAmount: 50_000, budgetUnit: 'project', budgetCurrency: 'EUR', notIn: null, scoredAt: now } as const;
    await db.insert(findScores).values({ workspaceId, findId: find.id, ...score });
    await db.insert(replyIdeas).values({ workspaceId, findId: find.id, text: 'Ask about permits.', startedAt: now, writtenAt: now });
    expect(await rateFind(db, captureLogs().logger, workspaceId, { searchId, findId: find.id, relevant: true }, now)).toBe(true);
    const elsewhere = await scoredElsewhere([find.id, unscored.id], score, now);
    await answeredIn({ workspaceId, elsewhere, used, now });
    const maps = await mapped({ workspaceId, elsewhere, now });
    const { emailed, telegrammed } = await told({ workspaceId, elsewhere, findId: find.id, used, now });
    await db.insert(telegramChats).values([{ userId: user.id, chatId: 77, createdAt: now, failedAt: used }, { userId: (await newOwner(db)).userId, chatId: 78 }]);
    const { subscription } = newPushBrowser('https://fcm.googleapis.com');
    await saveDevice(db, captureLogs().logger, session.session, 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0', subscription, now);
    const business = { industry: 'Pools', services: 'Gunite pools', rates: '$150 an hour', area: null, portfolio: ['https://pools.example/work'] };
    await saveBusiness(db, captureLogs().logger, workspaceId, business, now);
    await saveBusiness(db, captureLogs().logger, elsewhere, { ...business, industry: 'Theirs' }, now);
    const granted = new Date(now.getTime() - 60_000);
    const { billing, bought, toppedUp } = await billed({ workspaceId, elsewhere, granted, now });
    const usage = await counted({ workspaceId, searchId: saved!.id, elsewhere });
    const other = await newUser();
    await db.insert(accessLogs).values({ userId: other.id, ip: '203.0.113.10', method: 'GET', route: '/app' });
    // A paused sign-in is recorded by email alone; it is still about this account, unlike one for another address.
    await db.insert(securityEvents).values([
      { event: 'sign_in_password', succeeded: false, email: user.email, details: { reason: 'paused' }, createdAt: now },
      { event: 'sign_in_password', succeeded: false, email: other.email, details: { reason: 'paused' }, createdAt: now }
    ]);
    const fresh = (await findUserByEmail(db, user.email))!;
    const [workspace] = await db.select({ createdAt: workspaces.createdAt }).from(workspaces).where(eq(workspaces.id, workspaceId));

    const logs = captureLogs();
    const exported = await accountExport(deps(logs, now), fresh);
    expect(exported).toEqual({
      exportedAt: now.toISOString(),
      account: { id: user.id, email: user.email, emailConfirmedAt: fresh.emailVerifiedAt, hasPassword: false, termsVersion: LEGAL_VERSION, termsAcceptedAt: now, createdAt: fresh.createdAt, updatedAt: now },
      workspaces: [
        {
          id: workspaceId,
          name: 'My workspace',
          role: 'owner',
          createdAt: workspace!.createdAt,
          lifetimeAt: null,
          previewedAt: null,
          stealthSince: used, claudeModels: PICKED, searchLanguage: 'es',
          business: { ...business, updatedAt: now },
          providerKeys: [{ provider: 'brave', savedAt: now }],
          searches: [{ name: 'Pools', language: 'es', sells: 'product', offer: 'Custom pools', audience: 'Homeowners', painPoints: ['no builder calls back'], charges: 'monthly', minBudgets: [{ amount: 100, currency: 'EUR', unit: 'month' }], phrases: ['need a pool builder'], rotates: true, exclusions: ['for hire'], routes: [{ provider: 'perplexity', sites: ['reddit'] }], subreddits: ['localseo'], lookBack: '24h', frequency: '1h', minScore: 30, examples: [{ title: 'Pool wanted', summary: 'Wants a pool.', relevant: true }], createdAt: saved!.createdAt, pausedAt: now, ...emails, client: null }],
          clients: [], clientDays: [], clientReports: [],
          communities: [{ community: 'reddit.com/r/pools', ordinaryBeforeEachReply: 12, topic: 'pool care', postsLookedForAt: used, createdAt: now }, { community: 'x.com', ordinaryBeforeEachReply: 5, topic: null, postsLookedForAt: null, createdAt: now }],
          ordinaryPosts: [{ community: 'reddit.com/r/pools', url: 'https://www.reddit.com/r/pools/comments/9', title: 'Green water', summary: 'Asks why the water is green.', publishedAt: used, foundAt: now, dismissedAt: null, doneAt: used, doneAs: 'comment', doneFor: null, ownUrl: 'https://www.reddit.com/r/pools/comments/9/mine' }],
          finds: [{ url: find.url, site: find.site, title: find.title, snippet: find.snippet, publishedAt: null, firstSeenAt: find.firstSeenAt, status: 'won', statusBeforeHidden: null, notes: 'Called them', valueWonCents: 120_000, savedAt: now, ...score, replyIdea: 'Ask about permits.', replyIdeaWrittenAt: now, emailedAt: emailed, notifiedAt: used, sentToTelegramAt: telegrammed, taskFor: null, taskDay: null, doneAt: null, doneAs: null, doneFor: null, ownUrl: null }, expect.objectContaining({ url: unscored.url, status: 'hidden', statusBeforeHidden: 'contacted', emailedAt: null, notifiedAt: null, sentToTelegramAt: null, taskFor: null, taskDay: null, doneAt: null, doneAs: null, doneFor: null, ownUrl: null, type: null, intent: null, summary: null, scoredAt: null, replyIdea: null })],
          ratings: [{ search: 'Pools', url: find.url, relevant: true, ratedAt: now }],
          credits: [
            { amount: 2000, reason: 'monthly plan', expiresAt: now, createdAt: granted },
            { amount: -1, reason: 'search run', expiresAt: null, createdAt: now }
          ],
          billing,
          checkouts: [bought],
          automaticTopUps: [toppedUp],
          ...maps,
          ...usage
        }
      ],
      sessions: [{ stage: 'signed_in', createdAt: now, expiresAt: session.session.expiresAt }],
      notificationDevices: [{ name: 'Firefox on Linux', createdAt: now, failedAt: null, endedAt: null }],
      telegramChat: { chatId: 77, createdAt: now, failedAt: used, endedAt: null },
      twoFactor: { authenticatorApp: { confirmedAt: now, createdAt: now }, passkeys: [{ name: 'Laptop', transports: ['internal'], createdAt: now, lastUsedAt: used }], recoveryCodes: { unused: 1, used: 1 } },
      securityLog: [
        { event: 'terms_accepted', succeeded: true, email: null, ip: CONTEXT.ip, userAgent: CONTEXT.userAgent, details: { version: LEGAL_VERSION }, createdAt: now },
        { event: 'sign_in_password', succeeded: false, email: user.email, ip: null, userAgent: null, details: { reason: 'paused' }, createdAt: now }
      ],
      accessLog: [{ ip: '203.0.113.9', method: 'GET', route: '/app', createdAt: now }]
    });
    const text = JSON.stringify(exported);
    const secrets = [
      'passwordHash',
      'publicKey',
      'codeHash',
      'secret',
      `key-${user.id}`,
      `${user.id}-a`,
      `${user.id}-b`,
      Buffer.from('public').toString('base64'),
      '203.0.113.10',
      other.email,
      subscription.endpoint,
      ...Object.values(subscription.keys),
      session.token,
      session.session.id,
      Buffer.from('totp-secret-bytes').toString('base64'),
      'totp-secret-bytes',
      'sealed-key-bytes',
      Buffer.from('sealed-key-bytes').toString('base64')
    ];
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(await eventsOf(user.id, 'data_exported')).toMatchObject([{ succeeded: true, createdAt: now }]);
    expect(logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Account data exported', userId: user.id, workspaces: 1, finds: 2 });
    // A member's export holds the workspace, but not the business profile, plan and checkouts, which only its owner sees.
    await db.insert(memberships).values({ workspaceId, userId: other.id, role: 'member' });
    const members = await accountExport(deps(captureLogs(), now), other);
    expect(members.workspaces.find(({ id }) => id === workspaceId)).toMatchObject({ role: 'member', business: null, billing: null, checkouts: [], automaticTopUps: [], searches: [{ name: 'Pools' }] });
  });

  it('holds the clients of its workspaces with their days, tasks, searches, reports and what was done for them, and none of another’s', async () => {
    const now = new Date('2026-12-22T12:00:00.000Z');
    const [mine, theirs] = [await newOwner(db), await newOwner(db)];
    const find = await newFind(db);
    const fields = { tasksPerDay: 2, hour: 9, timeZone: 'UTC', notify: true, email: false, createdAt: now };
    for (const [{ workspaceId }, name] of [[mine, 'Acme'], [theirs, 'Theirs']] as const) {
      const [client] = await db.insert(clients).values({ ...fields, workspaceId, name, nextAt: new Date('2460-01-01T00:00:00.000Z') }).returning();
      await db.insert(clientDays).values({ clientId: client!.id, day: '2026-12-21', wanted: 2, picked: 1 });
      await db.insert(workspaceFinds).values({ workspaceId, findId: find.id });
      await db.insert(clientTasks).values({ workspaceId, findId: find.id, clientId: client!.id, day: '2026-12-21' });
      const community = await joinAt(db, workspaceId);
      const postId = await addPost(db, { workspaceId, communityId: community }, `${name} asks`);
      await db.insert(actions).values({ workspaceId, postId, type: 'comment', clientId: client!.id, doneAt: now, day: '2026-12-22' });
      await db.insert(clientReports).values([{ clientId: client!.id, clientName: `${name} then`, month: '2026-11-01', shareKey: randomUUID(), ratios: { [community]: 7 }, createdAt: now }, { clientId: client!.id, clientName: name, month: '2026-12-01', createdAt: now }]);
      const [other] = await db.insert(clients).values({ ...fields, createdAt: new Date(now.getTime() + 1), workspaceId, name: `${name} Spas`, nextAt: new Date('2460-01-01T00:00:00.000Z') }).returning();
      await db.insert(actions).values({ workspaceId, findId: find.id, type: 'bid', clientId: other!.id, ownUrl: `https://${name.toLowerCase()}.example/bid`, doneAt: now, day: '2026-12-22' });
      await db.insert(searches).values({ workspaceId, clientId: client!.id, name: 'Spas', phrases: ['hot tub'], exclusions: [], routes: [], lookBack: '24h', frequency: '1d', pausedAt: now });
    }
    const [user] = await db.select().from(users).where(eq(users.id, mine.userId));
    const { workspaces: held } = await accountExport(deps(captureLogs(), now), user!);
    expect(held).toMatchObject([{ clients: [{ ...fields, name: 'Acme' }, { name: 'Acme Spas' }], clientDays: [{ client: 'Acme', day: '2026-12-21', wanted: 2, picked: 1 }], clientReports: [{ client: 'Acme then', month: '2026-11-01', createdAt: now, shared: true, ordinaryBeforeEachReply: { 'reddit.com/r/pools': 7 } }, { client: 'Acme', month: '2026-12-01', createdAt: now, shared: false, ordinaryBeforeEachReply: null }], ordinaryPosts: [{ title: 'Acme asks', doneAt: now, doneAs: 'comment', doneFor: 'Acme' }], searches: [{ name: 'Spas', client: 'Acme' }], finds: [{ url: find.url, taskFor: 'Acme', taskDay: '2026-12-21', doneAt: now, doneAs: 'bid', doneFor: 'Acme Spas', ownUrl: 'https://acme.example/bid' }] }]);
  });

  it('leaves out the events of an earlier, deleted account that had the same address', async () => {
    const email = uniqueEmail('reused');
    const earlier = await newUser(email);
    const before = new Date(earlier.createdAt.getTime() + 1);
    await db.insert(securityEvents).values({ event: 'sign_in_password', succeeded: false, email, details: { reason: 'paused' }, createdAt: before });
    await deleteAccount(deps(captureLogs(), before), earlier);
    const later = await newUser(email);
    const after = new Date(later.createdAt.getTime() + 1);
    await db.insert(securityEvents).values({ event: 'sign_in_password', succeeded: false, email, details: { reason: 'paused again' }, createdAt: after });
    expect((await accountExport(deps(), later)).securityLog).toEqual([{ event: 'sign_in_password', succeeded: false, email, ip: null, userAgent: null, details: { reason: 'paused again' }, createdAt: after }]);
  });

  it('leaves out the email-only events from before the account moved to its address', async () => {
    const email = uniqueEmail('freed');
    const [mover, leaver] = [await newUser(), await newUser(email)];
    const before = new Date(Date.now() + 1000);
    await db.insert(securityEvents).values({ event: 'sign_in_password', succeeded: false, email, details: { reason: 'paused, earlier owner' }, createdAt: before });
    await deleteAccount(deps(), leaver);
    const moved = new Date(before.getTime() + 1000);
    await db.insert(securityEvents).values({ event: 'email_changed', succeeded: false, userId: mover.id, details: { reason: 'an earlier failed try' }, createdAt: new Date(before.getTime() - 500) });
    await requestEmailChange(deps(), await signedInAs(mover), email);
    expect(await confirmEmailChange(deps(captureLogs(), moved), await changeLink(email))).toBe('changed');
    const after = new Date(moved.getTime() + 1000);
    await db.insert(securityEvents).values({ event: 'sign_in_password', succeeded: false, email, details: { reason: 'paused, this owner' }, createdAt: after });
    const fresh = (await findUserByEmail(db, email))!;
    const log = (await accountExport(deps(), fresh)).securityLog;
    expect(log.filter(entry => entry.event === 'sign_in_password').map(entry => entry.details)).toEqual([{ reason: 'paused, this owner' }]);
  });

  it('lists each saved provider key only under the workspace that saved it', async () => {
    const [user, owner] = [await newUser(), await newUser()];
    const [own, shared] = [await workspaceOf(user), await workspaceOf(owner)];
    await db.insert(memberships).values({ workspaceId: shared, userId: user.id, role: 'member' });
    const savedAt = new Date('2026-12-21T09:00:00.000Z');
    await db.insert(providerKeys).values([
      { workspaceId: own, provider: 'brave', sealed: Buffer.from('a'), savedAt },
      { workspaceId: shared, provider: 'exa', sealed: Buffer.from('b'), savedAt }
    ]);
    const exported = await accountExport(deps(), user);
    const keysOf = (id: string) => exported.workspaces.find(workspace => workspace.id === id)!.providerKeys;
    expect(keysOf(own)).toEqual([{ provider: 'brave', savedAt }]);
    expect(keysOf(shared)).toEqual([{ provider: 'exa', savedAt }]);
  });

  it('lists each find only under the workspace that holds it', async () => {
    const [user, owner] = [await newUser(), await newUser()];
    const [own, shared] = [await workspaceOf(user), await workspaceOf(owner)];
    await db.insert(memberships).values({ workspaceId: shared, userId: user.id, role: 'member' });
    const [mine, theirs] = [await newFind(db), await newFind(db)];
    await db.insert(workspaceFinds).values([
      { workspaceId: own, findId: mine.id },
      { workspaceId: shared, findId: theirs.id }
    ]);
    const exported = await accountExport(deps(), user);
    const urls = (id: string) => exported.workspaces.find(workspace => workspace.id === id)!.finds.map(find => find.url);
    expect(exported.workspaces.map(workspace => [workspace.id, workspace.role]).sort()).toEqual([[own, 'owner'], [shared, 'member']].sort());
    expect(urls(own)).toEqual([mine.url]);
    expect(urls(shared)).toEqual([theirs.url]);
  });

  it('gives an account with no workspace an empty list, and says whether it has a password', async () => {
    const user = await createUser(db, captureLogs().logger, { email: uniqueEmail(), passwordHash: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA', verified: true }, new Date());
    await db.delete(workspaces).where(eq(workspaces.id, await workspaceOf(user)));
    expect(await accountExport(deps(), user)).toMatchObject({ account: { hasPassword: true }, workspaces: [], sessions: [], notificationDevices: [], telegramChat: null, securityLog: [], accessLog: [], twoFactor: { recoveryCodes: { unused: 0, used: 0 } } });
  });
});

describe('renameWorkspace', () => {
  it('renames only the workspace it is given, and only when the user owns it, and records it', async () => {
    const [user, other] = [await newUser(), await newUser()];
    const [own, theirs] = [await workspaceOf(user), await workspaceOf(other)];
    const second = await newWorkspace(db);
    await db.insert(memberships).values({ workspaceId: second.id, userId: user.id, role: 'owner' });
    const nameOf = async (id: string) => (await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, id)))[0]!.name;
    expect(await renameWorkspace(deps(), user, own, 'Pool Pros')).toBe(true);
    expect([await nameOf(own), await nameOf(second.id), await nameOf(theirs)]).toEqual(['Pool Pros', second.name, 'My workspace']);
    expect(await eventsOf(user.id, 'workspace_renamed')).toMatchObject([{ succeeded: true, details: { workspaceId: own } }]);
    const logs = captureLogs();
    expect(await renameWorkspace(deps(logs), user, theirs, 'Taken over')).toBe(false);
    expect(await nameOf(theirs)).toBe('My workspace');
    expect(logs.lines()).toMatchObject([{ level: 40, msg: 'Workspace rename refused: the user does not own it', userId: user.id, workspaceId: theirs }]);
    expect(await eventsOf(user.id, 'workspace_renamed')).toHaveLength(1);
  });

  it('refuses a member of the workspace who is not its owner', async () => {
    const [owner, member] = [await newUser(), await newUser()];
    const shared = await workspaceOf(owner);
    await db.insert(memberships).values({ workspaceId: shared, userId: member.id, role: 'member' });
    expect(await renameWorkspace(deps(), member, shared, 'Taken over')).toBe(false);
    expect((await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, shared)))[0]!.name).toBe('My workspace');
    expect(await eventsOf(member.id, 'workspace_renamed')).toEqual([]);
  });
});

describe('changing the email', () => {
  it('moves the account to the new address once its link is opened, signs out every device and tells the old address', async () => {
    const user = await newUser();
    const session = await createSession(db, captureLogs().logger, user.id, 'signed_in', new Date());
    const next = uniqueEmail('moved');
    const requestLogs = captureLogs();
    expect(await requestEmailChange(deps(requestLogs), await signedInAs(user), next)).toBe('sent');
    expect(requestLogs.lines().filter(line => line.msg === 'Email sent').map(line => line.purpose)).toEqual(['change_email']);
    expect((await findUserByEmail(db, user.email))?.id).toBe(user.id);
    expect(await eventsOf(user.id, 'email_change_requested')).toMatchObject([{ succeeded: true }]);
    const token = await changeLink(next);
    const logs = captureLogs();
    expect(await confirmEmailChange(deps(logs), token)).toBe('changed');
    expect(await findUserByEmail(db, next)).toMatchObject({ id: user.id, emailVerifiedAt: expect.any(Date) });
    expect(await findUserByEmail(db, user.email)).toBeUndefined();
    expect(await readSession(db, captureLogs().logger, session.token, new Date())).toBeUndefined();
    const notice = await catcher.waitFor(user.email, 'Your ClientSearch email was changed');
    expect(notice.text).toContain(`changed to ${next}`);
    expect(await eventsOf(user.id, 'email_changed')).toMatchObject([{ succeeded: true, email: next }]);
    expect(logs.lines().at(-1)).toMatchObject({ level: 30, msg: 'Account email changed', userId: user.id });
    expect(logs.lines().filter(line => line.msg === 'Email sent').map(line => line.purpose)).toEqual(['email_changed']);
    expect(await confirmEmailChange(deps(), token)).toBe('invalid');
  });

  it('voids every other link the account had once it moves, so a reset link sent to the old address stops working', async () => {
    const user = await newUser();
    const next = uniqueEmail('moved');
    const issue = (purpose: 'sign_in' | 'reset_password' | 'verify_email') => issueEmailToken(db, captureLogs().logger, { purpose, email: user.email, userId: user.id }, new Date());
    const reset = await issue('reset_password');
    await issue('sign_in');
    await issue('verify_email');
    const otherUser = await newUser();
    await issueEmailToken(db, captureLogs().logger, { purpose: 'reset_password', email: otherUser.email, userId: otherUser.id }, new Date());
    await requestEmailChange(deps(), await signedInAs(user), next);
    const logs = captureLogs();
    expect(await confirmEmailChange(deps(logs), await changeLink(next))).toBe('changed');
    expect(await db.select({ purpose: emailTokens.purpose, used: emailTokens.usedAt }).from(emailTokens).where(eq(emailTokens.userId, user.id))).toEqual([{ purpose: 'change_email', used: expect.any(Date) }]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Email links revoked', userId: user.id, purpose: 'all', revoked: 3 }));
    expect(await resetPassword(deps(), reset, 'a long enough new password')).toBe(false);
    expect(await db.select({ purpose: emailTokens.purpose }).from(emailTokens).where(eq(emailTokens.userId, otherUser.id))).toEqual([{ purpose: 'reset_password' }]);
  });

  it('emails a note instead of a link when the new address already has an account, and changes nothing', async () => {
    const [user, owner] = [await newUser(), await newUser()];
    const logs = captureLogs();
    expect(await requestEmailChange(deps(logs), await signedInAs(user), owner.email)).toBe('sent');
    expect(logs.lines().filter(line => line.msg === 'Email sent').map(line => line.purpose)).toEqual(['email_in_use']);
    const note = await catcher.waitFor(owner.email, 'This email already has a ClientSearch account');
    expect(note.text).not.toContain('http');
    expect(await eventsOf(user.id, 'email_change_requested')).toMatchObject([{ succeeded: false, details: { reason: 'new email already has an account' } }]);
    expect(await db.select().from(emailTokens).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.purpose, 'change_email')))).toEqual([]);
  });

  it('changes nothing and keeps the link usable when the notice to the old address cannot be sent', async () => {
    const old = uniqueEmail('unreachable');
    const refusing = await startMailCatcher({ refuse: address => address === old });
    try {
      const user = await newUser(old);
      const next = uniqueEmail('moved');
      const viaRefusing = authDeps(db, captureLogs(), refusing);
      await requestEmailChange(viaRefusing, await signedInAs(user), next);
      const token = String(linkIn(await refusing.waitFor(next, 'Confirm your new email for ClientSearch'), '/confirm-email').searchParams.get('token'));
      await expect(confirmEmailChange(viaRefusing, token)).rejects.toThrow('The email_changed email was not sent');
      expect((await db.select({ email: users.email }).from(users).where(eq(users.id, user.id)))[0]!.email).toBe(old);
      expect(await eventsOf(user.id, 'email_changed')).toEqual([]);
      expect(await confirmEmailChange(deps(), token)).toBe('changed');
    } finally {
      await refusing.close();
    }
  });

  it('refuses a link whose address was taken after it was sent', async () => {
    const user = await newUser();
    const next = uniqueEmail('raced');
    await requestEmailChange(deps(), await signedInAs(user), next);
    const token = await changeLink(next);
    await newUser(next);
    const logs = captureLogs();
    expect(await confirmEmailChange(deps(logs), token)).toBe('taken');
    expect(logs.lines().filter(line => (line.level as number) >= 40)).toMatchObject([
      { level: 40, msg: 'Email change refused: the new address already has an account', userId: user.id, err: { cause: { code: '23505', constraint: 'users_email_unique' } } },
      { level: 40, msg: 'Security event recorded', event: 'email_changed' }
    ]);
    expect((await db.select({ email: users.email }).from(users).where(eq(users.id, user.id)))[0]!.email).toBe(user.email);
    expect(await eventsOf(user.id, 'email_changed')).toMatchObject([{ succeeded: false, details: { reason: 'new email already has an account' } }]);
    expect(await confirmEmailChange(deps(), token)).toBe('invalid');
  });

  it('cancels a pending link when the account signs out everywhere, resets its password or asks for another address', async () => {
    const pending = async (user: User) => {
      await requestEmailChange(deps(), await signedInAs(user), uniqueEmail('pending'));
      return (await db.select({ id: emailTokens.id }).from(emailTokens).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.purpose, 'change_email')))).length;
    };
    const signedOut = await newUser();
    expect(await pending(signedOut)).toBe(1);
    const kept = await createSession(db, captureLogs().logger, signedOut.id, 'signed_in', new Date());
    await endAllSessions(db, captureLogs().logger, signedOut.id, kept.session);
    expect(await db.select().from(emailTokens).where(and(eq(emailTokens.userId, signedOut.id), eq(emailTokens.purpose, 'change_email')))).toEqual([]);

    const reset = await newUser();
    const first = uniqueEmail('first');
    await requestEmailChange(deps(), await signedInAs(reset), first);
    const firstLink = await changeLink(first);
    const resetLink = await issueEmailToken(db, captureLogs().logger, { purpose: 'reset_password', email: reset.email, userId: reset.id }, new Date());
    expect(await resetPassword(deps(), resetLink, 'a long enough new password')).toBe(true);
    expect(await confirmEmailChange(deps(), firstLink)).toBe('invalid');

    const changed = await newUser();
    const [earlier, later] = [uniqueEmail('earlier'), uniqueEmail('later')];
    await requestEmailChange(deps(), await signedInAs(changed), earlier);
    const earlierLink = await changeLink(earlier);
    await requestEmailChange(deps(), await signedInAs(changed), later);
    expect(await confirmEmailChange(deps(), earlierLink)).toBe('invalid');
    expect(await confirmEmailChange(deps(), await changeLink(later))).toBe('changed');

    const replaced = await newUser();
    const [mistyped, owner] = [uniqueEmail('mistyped'), await newUser()];
    await requestEmailChange(deps(), await signedInAs(replaced), mistyped);
    const mistypedLink = await changeLink(mistyped);
    await requestEmailChange(deps(), await signedInAs(replaced), owner.email);
    expect(await confirmEmailChange(deps(), mistypedLink)).toBe('invalid');
  });

  it('leaves exactly one working link when the same account asks for two addresses at once', async () => {
    for (let round = 0; round < 10; round += 1) {
      const user = await newUser();
      const [one, other] = [await signedInAs(user), await signedInAs(user)];
      await Promise.all([requestEmailChange(deps(), one, uniqueEmail('overlap-a')), requestEmailChange(deps(), other, uniqueEmail('overlap-b'))]);
      const pending = await db.select({ id: emailTokens.id }).from(emailTokens).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.purpose, 'change_email'), isNull(emailTokens.usedAt)));
      expect(pending).toHaveLength(1);
    }
  });

  it('sends no link, and says so, when the session that asked was signed out before the request ran', async () => {
    const current = await signedInAs(await newUser());
    const next = uniqueEmail('after-sign-out');
    await endAllSessions(db, captureLogs().logger, current.user.id);
    const logs = captureLogs();
    expect(await requestEmailChange(deps(logs), current, next)).toBe('signed_out');
    expect(logs.lines().filter(line => line.msg === 'Email sent')).toEqual([]);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, userId: current.user.id, msg: 'Email change refused: the session asking for it was signed out' }));
    expect(await db.select().from(emailTokens).where(and(eq(emailTokens.userId, current.user.id), eq(emailTokens.purpose, 'change_email')))).toEqual([]);
    expect(await eventsOf(current.user.id, 'email_change_requested')).toMatchObject([{ succeeded: false, details: { reason: 'session signed out' } }]);
  });

  it('cancels a link that was being issued while the account signed out everywhere', async () => {
    const user = await newUser();
    const issuing = await openAccountLock(db, user.id);
    await issueEmailToken(issuing.tx, captureLogs().logger, { purpose: 'change_email', email: uniqueEmail('in-flight'), userId: user.id }, new Date());
    let signedOut = false;
    const signingOut = endAllSessions(db, captureLogs().logger, user.id).finally(() => (signedOut = true));
    await untilBlockedOrDone(observer.db, () => signedOut);
    await issuing.commit();
    await signingOut;
    expect(await db.select().from(emailTokens).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.purpose, 'change_email')))).toEqual([]);
  });

  it('refuses a link revoked by a request that held the account while it was opened, without deadlocking', async () => {
    const current = await signedInAs(await newUser());
    const next = uniqueEmail('crossing');
    await requestEmailChange(deps(), current, next);
    const link = await changeLink(next);
    const replacing = await openAccountLock(db, current.user.id);
    let settled = false;
    const confirming = confirmEmailChange(deps(), link).finally(() => (settled = true));
    await untilBlockedOrDone(observer.db, () => settled);
    await revokeEmailTokens(replacing.tx, captureLogs().logger, current.user.id, 'change_email');
    await replacing.commit();
    expect(await confirming).toBe('invalid');
    expect((await findUserByEmail(db, current.user.email))?.id).toBe(current.user.id);
  });

  it('moves one account and answers taken for the other when two links for the same address are opened at once', async () => {
    for (let round = 0; round < 5; round += 1) {
      const next = uniqueEmail('contested');
      const [first, second] = [await newUser(), await newUser()];
      await requestEmailChange(deps(), await signedInAs(first), next);
      const firstLink = await changeLink(next);
      await requestEmailChange(deps(), await signedInAs(second), next);
      const links = () => catcher.messages().filter(mail => mail.to.includes(next) && mail.subject === 'Confirm your new email for ClientSearch');
      await expect.poll(() => links().length).toBe(2);
      const secondLink = String(linkIn(links()[1]!, '/confirm-email').searchParams.get('token'));
      const outcomes = await Promise.all([confirmEmailChange(deps(), firstLink), confirmEmailChange(deps(), secondLink)]);
      expect(outcomes.sort()).toEqual(['changed', 'taken']);
      const owners = await db.select({ id: users.id }).from(users).where(eq(users.email, next));
      expect(owners).toHaveLength(1);
    }
  });

  it('fails loudly, and keeps the link, when the database refuses the new address for any other reason', async () => {
    const user = await newUser();
    // Stored addresses are lower case, so the database refuses this one with a check violation, not as taken.
    const shouting = await issueEmailToken(db, captureLogs().logger, { purpose: 'change_email', email: uniqueEmail('shout').toUpperCase(), userId: user.id }, new Date());
    await expect(confirmEmailChange(deps(), shouting)).rejects.toMatchObject({ cause: { code: '23514', constraint: 'users_email_is_lower_case' } });
    expect((await db.select({ usedAt: emailTokens.usedAt }).from(emailTokens).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.purpose, 'change_email'))))).toEqual([{ usedAt: null }]);
  });

  it('refuses an unknown, expired or other-purpose link', async () => {
    const user = await newUser();
    // A browser name of its own finds this run's entry alone, however often the suite has run against the database.
    const context = { ...CONTEXT, userAgent: `invalid-link-${randomUUID()}` };
    expect(await confirmEmailChange({ ...deps(), context }, 'not-a-token')).toBe('invalid');
    expect(await db.select().from(securityEvents).where(eq(securityEvents.userAgent, context.userAgent))).toMatchObject([{ event: 'email_changed', succeeded: false, userId: null, details: { reason: 'link invalid, used or expired' } }]);
    const signIn = await issueEmailToken(db, captureLogs().logger, { purpose: 'sign_in', email: uniqueEmail(), userId: user.id }, new Date());
    expect(await confirmEmailChange(deps(), signIn)).toBe('invalid');
    const orphan = await issueEmailToken(db, captureLogs().logger, { purpose: 'change_email', email: uniqueEmail(), userId: null }, new Date());
    expect(await confirmEmailChange(deps(), orphan)).toBe('invalid');
    expect((await db.select({ email: users.email }).from(users).where(eq(users.id, user.id)))[0]!.email).toBe(user.email);
  });
});

describe('how long a link to a new address works', () => {
  it('works for one hour after it is sent, and not a moment longer', async () => {
    expect(EMAIL_TOKEN_LIFETIME_MS.change_email).toBe(60 * 60 * 1000);
    const sent = new Date('2026-12-20T10:00:00Z');
    const linkAt = async (user: User) => issueEmailToken(db, captureLogs().logger, { purpose: 'change_email', email: uniqueEmail('timed'), userId: user.id }, sent);
    const openedAfter = (ms: number) => new Date(sent.getTime() + ms);
    const [early, late, onTime, lastMoment] = [await newUser(), await newUser(), await newUser(), await newUser()];
    expect(await confirmEmailChange(deps(captureLogs(), openedAfter(59 * 60 * 1000)), await linkAt(early))).toBe('changed');
    expect(await confirmEmailChange(deps(captureLogs(), openedAfter(61 * 60 * 1000)), await linkAt(late))).toBe('invalid');
    expect(await confirmEmailChange(deps(captureLogs(), openedAfter(60 * 60 * 1000 - 1)), await linkAt(lastMoment))).toBe('changed');
    expect(await confirmEmailChange(deps(captureLogs(), openedAfter(60 * 60 * 1000)), await linkAt(onTime))).toBe('invalid');
  });
});

describe('deleteAccount', () => {
  it('deletes the account, its own workspace and finds, and its sign-in records, and keeps the logs', async () => {
    const user = await newUser();
    const workspaceId = await workspaceOf(user);
    const find = await newFind(db);
    await db.insert(workspaceFinds).values({ workspaceId, findId: find.id, savedAt: new Date() });
    await db.insert(actions).values({ workspaceId, findId: find.id, type: 'bid', ownUrl: 'https://acme.example/bid', doneAt: new Date() });
    await db.insert(providerKeys).values({ workspaceId, provider: 'exa', sealed: Buffer.from('sealed'), savedAt: new Date() });
    await createSession(db, captureLogs().logger, user.id, 'signed_in', new Date());
    await issueEmailToken(db, captureLogs().logger, { purpose: 'sign_in', email: user.email, userId: null }, new Date());
    await db.insert(accessLogs).values({ userId: user.id, ip: '203.0.113.9', method: 'GET', route: '/app' });
    const customerId = `cus_${randomUUID()}`;
    await db.insert(billingAccounts).values({ workspaceId, customerId });
    const logs = captureLogs();
    expect(await deleteAccount(deps(logs), user)).toEqual({ workspaces: 1 });
    expect(await db.select().from(users).where(eq(users.id, user.id))).toEqual([]);
    expect(await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))).toEqual([]);
    expect(await db.select({ payload: jobs.payload }).from(jobs).where(and(eq(jobs.kind, END_BILLING_JOB), sql`${jobs.payload} -> 'customerIds' ? ${customerId}`))).toEqual([{ payload: { customerIds: [customerId], sessionIds: [], topUps: [] } }]);
    expect(await db.select().from(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspaceId))).toEqual([]);
    expect(await db.select().from(actions).where(eq(actions.workspaceId, workspaceId))).toEqual([]);
    expect(await db.select().from(providerKeys).where(eq(providerKeys.workspaceId, workspaceId))).toEqual([]);
    expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
    expect(await db.select().from(emailTokens).where(eq(emailTokens.email, user.email))).toEqual([]);
    expect(await db.select({ id: finds.id }).from(finds).where(eq(finds.id, find.id))).toHaveLength(1);
    expect(await db.select({ userId: accessLogs.userId }).from(accessLogs).where(eq(accessLogs.userId, user.id))).toEqual([{ userId: user.id }]);
    expect(await db.select({ userId: securityEvents.userId, succeeded: securityEvents.succeeded, details: securityEvents.details }).from(securityEvents).where(and(eq(securityEvents.email, user.email), eq(securityEvents.event, 'account_deleted')))).toEqual([{ userId: null, succeeded: true, details: { userId: user.id, workspaces: 1 } }]);
    expect(logs.lines().at(-1)).toMatchObject({ level: 30, msg: 'Account deleted', userId: user.id, workspaces: 1 });
  });

  it('deletes the workspace the user owns even when others belong to it, and keeps the ones they only belong to', async () => {
    const [owner, member] = [await newUser(), await newUser()];
    const [owned, joined] = [await workspaceOf(owner), await workspaceOf(member)];
    await db.insert(memberships).values([
      { workspaceId: owned, userId: member.id, role: 'member' },
      { workspaceId: joined, userId: owner.id, role: 'member' }
    ]);
    expect(await deleteAccount(deps(), owner)).toEqual({ workspaces: 1 });
    expect(await db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.id, [owned, joined]))).toEqual([{ id: joined }]);
    expect(await db.select({ userId: memberships.userId, role: memberships.role }).from(memberships).where(eq(memberships.workspaceId, joined))).toEqual([{ userId: member.id, role: 'owner' }]);
  });

  it('deletes the account without deadlocking against a link being opened for it', async () => {
    const user = await newUser();
    const link = await issueEmailToken(db, captureLogs().logger, { purpose: 'reset_password', email: user.email, userId: user.id }, new Date());
    const opening = await openAccountLock(db, user.id);
    let settled = false;
    const deleting = deleteAccount(deps(), user).finally(() => (settled = true));
    await untilBlockedOrDone(observer.db, () => settled);
    await opening.tx.update(emailTokens).set({ usedAt: new Date() }).where(eq(emailTokens.id, hashToken(link)));
    await opening.commit();
    expect(await deleting).toEqual({ workspaces: 1 });
    expect(await db.select().from(users).where(eq(users.id, user.id))).toEqual([]);
  });

  it('fails loudly and deletes nothing for an account that is already gone', async () => {
    const user = await newUser();
    await deleteAccount(deps(), user);
    await expect(deleteAccount(deps(), user)).rejects.toThrow(`Account deletion found no user ${user.id}`);
    expect(await db.select().from(securityEvents).where(and(eq(securityEvents.email, user.email), eq(securityEvents.event, 'account_deleted')))).toHaveLength(1);
  });
});
