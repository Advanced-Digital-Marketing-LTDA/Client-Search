import { sql } from 'drizzle-orm';
import { PROVIDER_IDS, type DeploymentMode, type ProviderId } from '../providers/registry.js';
import { FIND_TYPES } from '../ai/find-types.js';
import type { ClaudeModels } from '../ai/models.js';
import type { RatedExample } from '../ai/score.js';
import type { UsedProvider } from '../search/adapter.js';
import { CURRENCIES, type Minimum } from '../../search/budgets.js';
import { DEFAULT_LANGUAGE, LANGUAGES } from '../../search/languages.js';
import { CHARGE_KINDS, DEFAULT_CHARGE_KIND, DEFAULT_OFFER_KIND, OFFER_KINDS } from '../../search/offers.js';
import type { SiteId } from '../../search/sites.js';
import { BUSINESS_SOURCES, CHECK_OUTCOMES, HIRES, LEAD_STATUSES, LOOK_OUTCOMES, MAP_OUTCOMES, MOST_BUSINESSES, WEBSITE_KINDS, WEBSITE_STATES, type SearchSource } from '../../map.js';
import { LIFETIME_PLACES } from '../../pricing.js';
import type { PackId, Purchase } from '../billing/products.js';
import type { Box } from '../map/boxes.js';
import { EMAIL_FREQUENCIES } from '../alerts/schedule.js';
import { FREQUENCIES, LOOK_BACKS, type QueryProvider, type SearchRoute } from '../runner/plan.js';
import { type AnyPgColumn, bigint, boolean, check, customType, date, doublePrecision, foreignKey, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const searchLanguage = pgEnum('search_language', LANGUAGES);
export const currency = pgEnum('currency', CURRENCIES);

/** The account that owns all data. Every row a user can see belongs to one workspace. */
export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** When the workspace got the lifetime plan, which runs on its own provider keys: when it bought it, or its owner's account was first seen in FREE_ACCOUNT_EMAILS. Billing sets it. */
  lifetimeAt: timestamp('lifetime_at', { withTimezone: true }),
  /** When the workspace got its free preview of a search on the app's keys. */
  previewedAt: timestamp('previewed_at', { withTimezone: true }),
  /** When its owner turned stealth mode on, which holds sales replies in a community back until they took part in it; null while it is off. */
  stealthSince: timestamp('stealth_since', { withTimezone: true }),
  /** The Claude models its owner picked for its own key; null until they pick. */
  claudeModels: jsonb('claude_models').$type<ClaudeModels>(),
  /** The language its new searches start with. */
  searchLanguage: searchLanguage('search_language').notNull().default(DEFAULT_LANGUAGE)
});

/** The most ordinary interactions a user can ask of themselves before each sales reply in a community. */
export const MOST_ORDINARY = 50;

/** The communities a workspace's finds come from, such as a subreddit, with how much its user takes part in each before replying to sell. */
export const communities = pgTable(
  'communities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Which community it is, such as reddit.com/r/pools: see `communityOf`. */
    key: text('key').notNull(),
    /** How many ordinary interactions go before each sales reply. */
    ratio: integer('ratio').notNull(),
    /** What its user said they can talk about there, from when ordinary posts were looked for by it. Only the export of their data reads it. */
    topic: text('topic'),
    /** When the search for ordinary posts that runs now started; null while none does. */
    refreshingAt: timestamp('refreshing_at', { withTimezone: true }),
    /** When the last search for ordinary posts finished. */
    refreshedAt: timestamp('refreshed_at', { withTimezone: true }),
    createdAt: createdAt()
  },
  table => [
    unique('communities_workspace_key_unique').on(table.workspaceId, table.key),
    unique('communities_workspace_id_unique').on(table.workspaceId, table.id),
    check('communities_ratio', sql`${table.ratio} between 1 and ${sql.raw(String(MOST_ORDINARY))}`)
  ]
);

/** The ordinary posts of a community, which have nothing to sell to: its user answers them to take part there. Its text is never stored. */
export const communityPosts = pgTable(
  'community_posts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    communityId: uuid('community_id').notNull(),
    url: text('url').notNull(),
    urlHash: text('url_hash').notNull(),
    title: text('title'),
    /** What Claude says the post is about. */
    summary: text('summary').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    /** When its user said it is not one for them. */
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    createdAt: createdAt()
  },
  table => [
    unique('community_posts_community_url_unique').on(table.communityId, table.urlHash),
    unique('community_posts_workspace_id_unique').on(table.workspaceId, table.id),
    index('community_posts_created_at_idx').on(table.createdAt),
    foreignKey({ name: 'community_posts_community_fk', columns: [table.workspaceId, table.communityId], foreignColumns: [communities.workspaceId, communities.id] }).onDelete('cascade')
  ]
);

/** A public post, job or gig, stored once by its normalised URL and shared by every workspace that finds it. */
export const finds = pgTable(
  'finds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    url: text('url').notNull(),
    urlHash: text('url_hash').notNull().unique(),
    site: text('site').notNull(),
    /** Null for a post with no title of its own, such as a Mastodon or Bluesky post. */
    title: text('title'),
    /** Never written: a post's text is read once for scoring and never stored. No release before this column became nullable stored finds. */
    snippet: text('snippet'),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow()
  },
  table => [index('finds_first_seen_at_idx').on(table.firstSeenAt), check('finds_url_hash_is_sha256', sql`${table.urlHash} ~ '^[0-9a-f]{64}$'`)]
);

export const findStatus = pgEnum('find_status', ['new', 'opened', 'contacted', 'won', 'lost', 'hidden']);

/**
 * A workspace's own view of a find. A saved find (saved_at set) is kept until the user unsaves or deletes it, so the
 * find it points to cannot be deleted while this row exists.
 */
export const workspaceFinds = pgTable(
  'workspace_finds',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    findId: uuid('find_id')
      .notNull()
      .references(() => finds.id, { onDelete: 'restrict' }),
    status: findStatus('status').notNull().default('new'),
    /** Where a hidden find stood, to put it back there; null for one that is not hidden. */
    statusBeforeHidden: findStatus('status_before_hidden'),
    notes: text('notes'),
    valueWonCents: integer('value_won_cents'),
    savedAt: timestamp('saved_at', { withTimezone: true }),
    /** The search that brought the find to this workspace first; null once that search is deleted. */
    searchId: uuid('search_id').references(() => searches.id, { onDelete: 'set null' }),
    /** The community the post is in; null for one in none. */
    communityId: uuid('community_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  table => [
    primaryKey({ columns: [table.workspaceId, table.findId] }),
    index('workspace_finds_find_id_idx').on(table.findId),
    // Its migration lets go of the community alone, which this cannot say: the workspace stays.
    foreignKey({ name: 'workspace_finds_community_fk', columns: [table.workspaceId, table.communityId], foreignColumns: [communities.workspaceId, communities.id] }).onDelete('set null'),
    index('workspace_finds_community_id_idx').on(table.communityId),
    index('workspace_finds_search_id_idx').on(table.searchId, table.createdAt),
    index('workspace_finds_saved_idx').on(table.workspaceId, table.savedAt).where(sql`${table.savedAt} is not null`),
    check('workspace_finds_value_won_not_negative', sql`${table.valueWonCents} >= 0`),
    check('workspace_finds_before_hidden', sql`(${table.status} = 'hidden') = (${table.statusBeforeHidden} is not null) and ${table.statusBeforeHidden} is distinct from 'hidden'`)
  ]
);

export const findType = pgEnum('find_type', FIND_TYPES);

/**
 * What Claude said about a workspace's find, for the search that brought it: written with the find, once
 * more when a search in another language finds it to be in its own, and deleted with it. The summary stands in for the post's text, which is never stored.
 */
export const findScores = pgTable(
  'find_scores',
  {
    workspaceId: uuid('workspace_id').notNull(),
    findId: uuid('find_id').notNull(),
    type: findType('type').notNull(),
    /** How likely the writer is to hire for or buy what the search offers, from 0 to 100. */
    intent: integer('intent').notNull(),
    summary: text('summary').notNull(),
    location: text('location'),
    budget: text('budget'),
    /** The budget for one of `budgetUnit`, which is one of the units its search had a smallest budget for, in that budget's currency; all null when it is in none of them. */
    budgetAmount: doublePrecision('budget_amount'),
    budgetUnit: text('budget_unit'),
    budgetCurrency: currency('budget_currency'),
    /** The languages the post was found not to be in, by the searches in them that scored it; null once a search was in its language, and for a find scored before this was kept. */
    notIn: searchLanguage('not_in').array(),
    scoredAt: timestamp('scored_at', { withTimezone: true }).notNull()
  },
  table => [
    primaryKey({ columns: [table.workspaceId, table.findId] }),
    foreignKey({ name: 'find_scores_workspace_find_fk', columns: [table.workspaceId, table.findId], foreignColumns: [workspaceFinds.workspaceId, workspaceFinds.findId] }).onDelete('cascade'),
    check('find_scores_intent_in_range', sql`${table.intent} between 0 and 100`),
    check('find_scores_priced', sql`(${table.budgetAmount} is null) = (${table.budgetUnit} is null)`),
    check('find_scores_priced_in', sql`(${table.budgetUnit} is null) = (${table.budgetCurrency} is null)`)
  ]
);

/** What a workspace says of its business, which Claude drafts its searches, scores its finds and writes its reply ideas by. */
export const businessProfiles = pgTable('business_profiles', {
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  industry: text('industry').notNull(),
  services: text('services').notNull(),
  rates: text('rates'),
  area: text('area'),
  /** Links to past work. */
  portfolio: text('portfolio').array().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull()
});

/** A find a search's user marked relevant or not, which the search's later finds are scored by. */
export const findRatings = pgTable(
  'find_ratings',
  {
    searchId: uuid('search_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    findId: uuid('find_id').notNull(),
    relevant: boolean('relevant').notNull(),
    ratedAt: timestamp('rated_at', { withTimezone: true }).notNull()
  },
  table => [
    primaryKey({ columns: [table.searchId, table.findId] }),
    index('find_ratings_workspace_find_idx').on(table.workspaceId, table.findId),
    foreignKey({ name: 'find_ratings_search_fk', columns: [table.searchId, table.workspaceId], foreignColumns: [searches.id, searches.workspaceId] }).onDelete('cascade'),
    foreignKey({ name: 'find_ratings_find_score_fk', columns: [table.workspaceId, table.findId], foreignColumns: [findScores.workspaceId, findScores.findId] }).onDelete('cascade')
  ]
);

/**
 * A person who signs in. The email is stored lower-cased; the password hash is Argon2id and absent for link-only accounts.
 * legal_version is the version of the terms and privacy policy the user last accepted, with the time they did.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull().unique(),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    passwordHash: text('password_hash'),
    legalVersion: text('legal_version'),
    legalAcceptedAt: timestamp('legal_accepted_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  table => [
    check('users_email_is_lower_case', sql`${table.email} = lower(${table.email})`),
    check('users_password_hash_is_argon2id', sql`${table.passwordHash} like '$argon2id$%'`),
    check('users_legal_acceptance_is_complete', sql`(${table.legalVersion} is null) = (${table.legalAcceptedAt} is null)`)
  ]
);

export const membershipRole = pgEnum('membership_role', ['owner', 'member']);

/** Who belongs to which workspace. A user's first sign-in creates their workspace and makes them its owner. */
export const memberships = pgTable(
  'memberships',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: membershipRole('role').notNull(),
    createdAt: createdAt()
  },
  table => [primaryKey({ columns: [table.workspaceId, table.userId] }), index('memberships_user_id_idx').on(table.userId)]
);

export const sessionStage = pgEnum('session_stage', ['second_factor', 'signed_in']);

/**
 * A browser's sign-in, keyed by the SHA-256 of the cookie token so a database leak gives no usable session. A session
 * in the second_factor stage has passed the password or link and is waiting for a code or passkey.
 */
export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    stage: sessionStage('stage').notNull(),
    secondFactorFailures: integer('second_factor_failures').notNull().default(0),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull()
  },
  table => [index('sessions_user_id_idx').on(table.userId), index('sessions_expires_at_idx').on(table.expiresAt), check('sessions_id_is_sha256', sql`${table.id} ~ '^[0-9a-f]{64}$'`)]
);

/**
 * A browser that shows notifications of new finds, by the address its push service gave it. It belongs to the sign-in
 * it was turned on in, so signing out there, or everywhere, ends its notifications too.
 */
export const pushDevices = pgTable('push_devices', {
  id: uuid('id').primaryKey().defaultRandom(),
  sessionId: text('session_id')
    .notNull()
    .unique()
    .references(() => sessions.id, { onDelete: 'cascade' }),
  /** Its browser and system, such as Chrome on Android. */
  name: text('name').notNull(),
  endpoint: text('endpoint').notNull().unique(),
  /** The browser's public key and secret, which each notification is encrypted for. */
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  createdAt: createdAt(),
  /** When the last notification could not be delivered; cleared once one is. */
  failedAt: timestamp('failed_at', { withTimezone: true }),
  /** When its push service said it takes no more notifications, such as after its user blocked them. */
  endedAt: timestamp('ended_at', { withTimezone: true })
});

/** The chat with the app's Telegram bot where a user gets their notifications. */
export const telegramChats = pgTable('telegram_chats', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** The chat's number at Telegram, which takes up to 52 bits. */
  chatId: bigint('chat_id', { mode: 'number' }).notNull(),
  createdAt: createdAt(),
  /** When the last message could not be sent; cleared once one is. */
  failedAt: timestamp('failed_at', { withTimezone: true }),
  /** When Telegram said the chat takes no more messages, such as after its user blocked the bot. */
  endedAt: timestamp('ended_at', { withTimezone: true })
});

/** A user's single-use link that connects their chat with the bot, keyed by the SHA-256 of its code. */
export const telegramLinks = pgTable(
  'telegram_links',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull()
  },
  table => [check('telegram_links_id_is_sha256', sql`${table.id} ~ '^[0-9a-f]{64}$'`)]
);

export const emailTokenPurpose = pgEnum('email_token_purpose', ['verify_email', 'sign_in', 'reset_password', 'change_email']);

/** A single-use link sent by email, keyed by the SHA-256 of its token. */
export const emailTokens = pgTable(
  'email_tokens',
  {
    id: text('id').primaryKey(),
    purpose: emailTokenPurpose('purpose').notNull(),
    email: text('email').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true })
  },
  table => [index('email_tokens_email_idx').on(table.email), check('email_tokens_id_is_sha256', sql`${table.id} ~ '^[0-9a-f]{64}$'`)]
);

/** A user's authenticator-app secret, encrypted with TOTP_ENCRYPTION_KEY. It counts as a second factor once confirmed. */
export const totpCredentials = pgTable('totp_credentials', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  secret: bytea('secret').notNull(),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  lastUsedStep: bigint('last_used_step', { mode: 'number' }),
  createdAt: createdAt()
});

/** A WebAuthn credential registered as a second factor, keyed by its base64url credential id. */
export const passkeys = pgTable(
  'passkeys',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    publicKey: bytea('public_key').notNull(),
    counter: bigint('counter', { mode: 'number' }).notNull(),
    transports: text('transports').array().notNull(),
    createdAt: createdAt(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true })
  },
  table => [index('passkeys_user_id_idx').on(table.userId)]
);

export const challengePurpose = pgEnum('challenge_purpose', ['register', 'authenticate']);

/** The one open WebAuthn challenge for a session, deleted when it is answered. */
export const webauthnChallenges = pgTable('webauthn_challenges', {
  sessionId: text('session_id')
    .primaryKey()
    .references(() => sessions.id, { onDelete: 'cascade' }),
  purpose: challengePurpose('purpose').notNull(),
  challenge: text('challenge').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull()
});

/** One-time codes that stand in for a second factor, stored as SHA-256 hashes. */
export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull().unique(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt()
  },
  table => [index('recovery_codes_user_id_idx').on(table.userId)]
);

/** The security audit log: sign-ins, failures, second-factor changes and resets. */
export const securityEvents = pgTable(
  'security_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    event: text('event').notNull(),
    succeeded: boolean('succeeded').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    email: text('email'),
    ip: text('ip'),
    userAgent: text('user_agent'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt()
  },
  table => [
    index('security_events_email_created_at_idx').on(table.email, table.createdAt),
    index('security_events_user_id_created_at_idx').on(table.userId, table.createdAt),
    index('security_events_created_at_idx').on(table.createdAt)
  ]
);

/**
 * Request counts for rate limits: one row per limit and caller, holding the current fixed window. The key is an unkeyed
 * SHA-256 of the limit's name and the caller's address or email. That keeps them out of plain view, but anyone with the
 * table can find one by hashing guesses, so treat the table as personal data.
 */
export const rateLimits = pgTable('rate_limits', {
  key: text('key').primaryKey(),
  windowStartedAt: timestamp('window_started_at', { withTimezone: true }).notNull(),
  hits: integer('hits').notNull()
});

/**
 * The access log the Marco Civil da Internet (art. 15) requires: when, from which address and on which route a signed-in
 * user used the app, kept 6 months. The user id has no foreign key, so the log outlives a deleted account for that time.
 */
export const accessLogs = pgTable(
  'access_logs',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    userId: uuid('user_id').notNull(),
    ip: text('ip').notNull(),
    method: text('method').notNull(),
    route: text('route'),
    createdAt: createdAt()
  },
  table => [index('access_logs_created_at_idx').on(table.createdAt), index('access_logs_user_id_created_at_idx').on(table.userId, table.createdAt)]
);

/** URL hashes of posts Claude gave no usable score for, each for the workspace it was asked for, so no later run asks again while an engine still lists them. */
export const declinedPosts = pgTable(
  'declined_posts',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    urlHash: text('url_hash').notNull(),
    declinedAt: timestamp('declined_at', { withTimezone: true }).notNull()
  },
  table => [primaryKey({ columns: [table.workspaceId, table.urlHash] }), index('declined_posts_declined_at_idx').on(table.declinedAt), check('declined_posts_url_hash_is_sha256', sql`${table.urlHash} ~ '^[0-9a-f]{64}$'`)]
);

/** URL hashes of unsaved finds and unanswered ordinary posts the retention sweep deleted, kept so the same post is never shown or emailed again. */
export const expiredFinds = pgTable(
  'expired_finds',
  {
    urlHash: text('url_hash').primaryKey(),
    expiredAt: timestamp('expired_at', { withTimezone: true }).notNull()
  },
  table => [check('expired_finds_url_hash_is_sha256', sql`${table.urlHash} ~ '^[0-9a-f]{64}$'`)]
);

export const incidentDecision = pgEnum('incident_decision', ['undecided', 'report', 'no_report']);

/**
 * The register of security incidents (ANPD Resolution 15/2024): the facts a notice to the ANPD needs, and the reasoning
 * for reporting or not, kept for every incident, including the ones not reported.
 */
export const securityIncidents = pgTable(
  'security_incidents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    summary: text('summary').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }),
    discoveredAt: timestamp('discovered_at', { withTimezone: true }).notNull(),
    dataAffected: text('data_affected').notNull(),
    peopleAffected: integer('people_affected'),
    risks: text('risks').notNull(),
    measures: text('measures').notNull(),
    decision: incidentDecision('decision').notNull().default('undecided'),
    decisionReason: text('decision_reason'),
    delayReason: text('delay_reason'),
    reportedToAnpdAt: timestamp('reported_to_anpd_at', { withTimezone: true }),
    usersNotifiedAt: timestamp('users_notified_at', { withTimezone: true }),
    recordedBy: uuid('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  table => [
    index('security_incidents_discovered_at_idx').on(table.discoveredAt),
    check('security_incidents_people_affected_not_negative', sql`${table.peopleAffected} >= 0`),
    check('security_incidents_decision_has_reason', sql`${table.decision} = 'undecided' or ${table.decisionReason} is not null`),
    check('security_incidents_report_needs_decision', sql`${table.reportedToAnpdAt} is null or ${table.decision} = 'report'`),
    check('security_incidents_occurred_by_discovery', sql`${table.occurredAt} is null or ${table.occurredAt} <= ${table.discoveredAt}`),
    check('security_incidents_reported_after_discovery', sql`${table.reportedToAnpdAt} is null or ${table.reportedToAnpdAt} >= ${table.discoveredAt}`),
    check('security_incidents_notified_after_discovery', sql`${table.usersNotifiedAt} is null or ${table.usersNotifiedAt} >= ${table.discoveredAt}`),
    // Each text has a character that is not white space.
    check(
      'security_incidents_text_not_blank',
      sql`${table.summary} ~ '\\S' and ${table.dataAffected} ~ '\\S' and ${table.risks} ~ '\\S' and ${table.measures} ~ '\\S'`
    ),
    check('security_incidents_reasons_not_blank', sql`(${table.decisionReason} is null or ${table.decisionReason} ~ '\\S') and (${table.delayReason} is null or ${table.delayReason} ~ '\\S')`)
  ]
);

export const jobStatus = pgEnum('job_status', ['queued', 'running', 'done', 'failed']);

/**
 * A unit of background work for the worker. A job is claimed under a lease: a worker that stops without finishing it
 * leaves the lease to run out, and the next worker takes the job again. The dedupe key, when set, makes enqueueing the
 * same work twice a no-op.
 */
export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    payload: jsonb('payload').notNull(),
    dedupeKey: text('dedupe_key').unique(),
    status: jobStatus('status').notNull().default('queued'),
    runAt: timestamp('run_at', { withTimezone: true }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull(),
    lockedBy: text('locked_by'),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: createdAt(),
    finishedAt: timestamp('finished_at', { withTimezone: true })
  },
  table => [
    index('jobs_due_idx').on(table.status, table.runAt),
    index('jobs_finished_at_idx').on(table.finishedAt),
    check('jobs_attempts_in_range', sql`${table.maxAttempts} >= 1 and ${table.attempts} >= 0 and ${table.attempts} <= ${table.maxAttempts}`),
    // A lease is whole or absent, and only a running job holds one.
    check('jobs_lease_is_whole', sql`(${table.status} = 'running') = (${table.lockedBy} is not null) and (${table.lockedBy} is null) = (${table.lockedUntil} is null)`),
    check('jobs_finished_when_done', sql`(${table.status} in ('done', 'failed')) = (${table.finishedAt} is not null)`)
  ]
);

/** Work that recurs: each time `next_run_at` comes, the worker enqueues one job for it and moves the time on. */
export const jobSchedules = pgTable(
  'job_schedules',
  {
    key: text('key').primaryKey(),
    kind: text('kind').notNull(),
    payload: jsonb('payload').notNull(),
    everySeconds: integer('every_seconds').notNull(),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }).notNull()
  },
  table => [index('job_schedules_next_run_at_idx').on(table.nextRunAt), check('job_schedules_interval_positive', sql`${table.everySeconds} > 0`)]
);

/** How the settings the worker can start without were when it last started: which are set, missing or wrong, and never a value. */
export const settingsReports = pgTable('settings_reports', {
  process: text('process').primaryKey(),
  mode: text('mode').$type<DeploymentMode>().notNull(),
  groups: jsonb('groups').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull()
});

/** The last time each worker process said it was alive; the health check fails when none has for too long. */
export const workerHeartbeats = pgTable(
  'worker_heartbeats',
  {
    workerId: text('worker_id').primaryKey(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    beatAt: timestamp('beat_at', { withTimezone: true }).notNull()
  },
  table => [index('worker_heartbeats_beat_at_idx').on(table.beatAt)]
);

export const provider = pgEnum('provider', PROVIDER_IDS as [ProviderId, ...ProviderId[]]);

/**
 * A workspace's own key for one provider: its values as JSON, sealed with PROVIDER_KEY_ENCRYPTION_KEY and bound to the
 * workspace and provider, so a sealed value copied to another row does not open.
 */
export const providerKeys = pgTable(
  'provider_keys',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    provider: provider('provider').notNull(),
    sealed: bytea('sealed').notNull(),
    savedAt: timestamp('saved_at', { withTimezone: true }).notNull()
  },
  table => [primaryKey({ columns: [table.workspaceId, table.provider] })]
);

export const offerKind = pgEnum('offer_kind', OFFER_KINDS);
export const chargeKind = pgEnum('charge_kind', CHARGE_KINDS);
export const lookBack = pgEnum('look_back', LOOK_BACKS);
export const searchFrequency = pgEnum('search_frequency', FREQUENCIES);
export const emailFrequency = pgEnum('email_frequency', EMAIL_FREQUENCIES);

/** The lowest score a search shows until its user picks another. */
export const DEFAULT_MIN_SCORE = 30;

/** The most sales tasks a client may get a day. */
export const MOST_TASKS = 10;

/** The clients a workspace finds work for. Each gets a number of sales tasks a day, picked from the finds of its searches. */
export const clients = pgTable(
  'clients',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tasksPerDay: integer('tasks_per_day').notNull(),
    /** The hour and time zone its tasks of the day are picked and told of at. */
    hour: integer('hour').notNull(),
    timeZone: text('time_zone').notNull(),
    nextAt: timestamp('next_at', { withTimezone: true }).notNull(),
    /** Whether its tasks go to the owner's devices and Telegram chat, and to their email. */
    notify: boolean('notify').notNull(),
    email: boolean('email').notNull(),
    /** What the links in its emails that turn them off carry, so they work without signing in. */
    emailKey: uuid('email_key').notNull().unique().defaultRandom(),
    createdAt: createdAt()
  },
  table => [
    index('clients_workspace_id_idx').on(table.workspaceId),
    // For the rows that name a client, so none can name another workspace's.
    unique('clients_id_workspace_unique').on(table.id, table.workspaceId),
    index('clients_next_at_idx').on(table.nextAt),
    check('clients_tasks_per_day', sql`${table.tasksPerDay} between 1 and ${sql.raw(String(MOST_TASKS))}`),
    check('clients_hour', sql`${table.hour} between 0 and 23`)
  ]
);

/** The days a client's sales tasks were picked, once each, and how many it was to get. */
export const clientDays = pgTable(
  'client_days',
  {
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'cascade' }),
    /** The date in the client's time zone. */
    day: date('day', { mode: 'string' }).notNull(),
    wanted: integer('wanted').notNull(),
    /** How many tasks it got, also once their finds are deleted. */
    picked: integer('picked').notNull()
  },
  table => [primaryKey({ columns: [table.clientId, table.day] }), check('client_days_counts', sql`${table.wanted} >= 1 and ${table.picked} between 0 and ${table.wanted}`)]
);

/** The finds picked as a client's sales tasks of a day. A workspace's find is picked once at most. */
export const clientTasks = pgTable(
  'client_tasks',
  {
    workspaceId: uuid('workspace_id').notNull(),
    findId: uuid('find_id').notNull(),
    clientId: uuid('client_id').notNull(),
    day: date('day', { mode: 'string' }).notNull()
  },
  table => [
    primaryKey({ columns: [table.workspaceId, table.findId] }),
    foreignKey({ name: 'client_tasks_client_fk', columns: [table.clientId, table.workspaceId], foreignColumns: [clients.id, clients.workspaceId] }).onDelete('cascade'),
    index('client_tasks_client_day_idx').on(table.clientId, table.day),
    foreignKey({ name: 'client_tasks_workspace_find_fk', columns: [table.workspaceId, table.findId], foreignColumns: [workspaceFinds.workspaceId, workspaceFinds.findId] }).onDelete('cascade'),
    foreignKey({ name: 'client_tasks_client_day_fk', columns: [table.clientId, table.day], foreignColumns: [clientDays.clientId, clientDays.day] }).onDelete('cascade')
  ]
);

/** What a user did on a post: a comment, a bid, a reply, a private message or a post of their own. */
export const actionType = pgEnum('action_type', ['comment', 'bid', 'reply', 'message', 'post']);

/** What a user did about a find, once they marked it done, which keeps the find until they undo it. */
export const actions = pgTable(
  'actions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    /** The find it was a sales action on; null for an ordinary one. */
    findId: uuid('find_id'),
    /** The ordinary post it was done on; null for a sales action. */
    postId: uuid('post_id'),
    /** The client it was done for; null for none, and once that client is deleted. */
    clientId: uuid('client_id'),
    type: actionType('type').notNull(),
    doneAt: timestamp('done_at', { withTimezone: true }).notNull(),
    /** The date it was done in its client's time zone; null when it was for none. It stays once that client is deleted. */
    day: date('day', { mode: 'string' }),
    /** The link to the user's own comment, bid or post, when they gave it. */
    ownUrl: text('own_url')
  },
  table => [
    unique('actions_workspace_find_unique').on(table.workspaceId, table.findId),
    unique('actions_workspace_post_unique').on(table.workspaceId, table.postId),
    check('actions_find_or_post', sql`num_nonnulls(${table.findId}, ${table.postId}) = 1`),
    // Its migration lets go of the client alone, which this cannot say: the workspace stays.
    foreignKey({ name: 'actions_client_fk', columns: [table.clientId, table.workspaceId], foreignColumns: [clients.id, clients.workspaceId] }).onDelete('set null'),
    index('actions_client_day_idx').on(table.clientId, table.day),
    foreignKey({ name: 'actions_workspace_find_fk', columns: [table.workspaceId, table.findId], foreignColumns: [workspaceFinds.workspaceId, workspaceFinds.findId] }).onDelete('cascade'),
    foreignKey({ name: 'actions_workspace_post_fk', columns: [table.workspaceId, table.postId], foreignColumns: [communityPosts.workspaceId, communityPosts.id] }).onDelete('cascade')
  ]
);

/** A client's report of a month that is over, which makes what was done for it that month final. */
export const clientReports = pgTable(
  'client_reports',
  {
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'cascade' }),
    /** The first day of the month. */
    month: date('month', { mode: 'string' }).notNull(),
    /** What the client was called when it was made, so renaming the client changes no report already sent. */
    clientName: text('client_name').notNull(),
    /** How many ordinary interactions the user wanted before each sales reply in its communities when it was made, by the community's id, so picking another number changes no report already sent. Null for one from before they were kept. */
    ratios: jsonb('ratios').$type<Record<string, number>>(),
    /** What the link that shows it without signing in carries; null while it is not shared. */
    shareKey: uuid('share_key').unique(),
    createdAt: createdAt()
  },
  table => [primaryKey({ columns: [table.clientId, table.month] }), check('client_reports_month', sql`extract(day from ${table.month}) = 1`)]
);

/**
 * A workspace's saved search: the offer it is for, the buyer phrases it looks for, the phrases that leave a result out, and where it looks,
 * as one route per paid provider with the sites it searches there. Its first run looks back `look_back`; later runs
 * pick up from the last.
 */
export const searches = pgTable(
  'searches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** The language of the posts it looks for. */
    language: searchLanguage('language').notNull().default(DEFAULT_LANGUAGE),
    /** Whether it sells a service or a product, which decides how its phrases are drafted and its finds scored and replied to. */
    sells: offerKind('sells').notNull().default(DEFAULT_OFFER_KIND),
    /** What the search is for, in the user's words: what they sell and where. Null for a search saved before searches had one. */
    offer: text('offer'),
    /** Whose posts count, in the user's words, also when someone else pays. Null for a search saved before searches had one. */
    audience: text('audience'),
    /** The problems the offer solves for them, in the user's words. Null for a search saved before searches had them. */
    painPoints: text('pain_points').array(),
    /** How its user charges, which its finds are scored, its phrases drafted and its reply ideas written by. */
    charges: chargeKind('charges').notNull().default(DEFAULT_CHARGE_KIND),
    /** The smallest budgets its user takes, each in a unit of their own: a find under the one for its unit is left out. Null for a search saved before searches had them. */
    minBudgets: jsonb('min_budgets').$type<Minimum[]>(),
    phrases: text('phrases').array().notNull(),
    /** Whether each run asks the paid providers for one phrase, the next of the list, rather than for all of them. Null, for all, on a search saved before searches could. */
    rotates: boolean('rotates'),
    exclusions: text('exclusions').array().notNull(),
    routes: jsonb('routes').$type<SearchRoute[]>().notNull(),
    /** The subreddits its engines that search Reddit also look in on their own. Null on a search saved before searches could. */
    subreddits: text('subreddits').array(),
    lookBack: lookBack('look_back').notNull(),
    frequency: searchFrequency('frequency').notNull(),
    /** The lowest score, from 0 to 100, of a find this search shows and alerts about. */
    minScore: integer('min_score').default(DEFAULT_MIN_SCORE),
    createdAt: createdAt(),
    pausedAt: timestamp('paused_at', { withTimezone: true }),
    /** Finds of its previews that its user marked relevant or not, by title and summary, which its finds are scored by. */
    examples: jsonb('examples').$type<RatedExample[]>(),
    /** How often it emails its new finds; null when it emails none. */
    emailFrequency: emailFrequency('email_frequency'),
    /** The hour and time zone a daily or weekly email comes at, and the day of a weekly one, from 0 for Sunday. */
    emailHour: integer('email_hour'),
    emailWeekday: integer('email_weekday'),
    emailTimeZone: text('email_time_zone'),
    emailNextAt: timestamp('email_next_at', { withTimezone: true }),
    /** When its emails were last turned on: it emails no find that came before. */
    emailSince: timestamp('email_since', { withTimezone: true }),
    emailPausedAt: timestamp('email_paused_at', { withTimezone: true }),
    /** What the links in its emails that pause them or turn them off carry, so they work without signing in. */
    emailKey: uuid('email_key').unique().defaultRandom(),
    /** When it was last set to notify its owner of new finds, on their devices and in Telegram: it tells of no find that came before. Null when it notifies none. */
    notifySince: timestamp('notify_since', { withTimezone: true }),
    /** The client its finds are sales tasks for; it then tells of none itself. Null when it is for none. */
    clientId: uuid('client_id'),
    /** When it last brought a new find it shows, or some of what it found went unscored, or it was saved again or resumed. Null when none of them happened since this was kept. */
    notEmptyAt: timestamp('not_empty_at', { withTimezone: true }),
    /** How many runs in a row found nothing, and when it runs next for that. Both null while it runs at its chosen frequency. */
    emptyRuns: integer('empty_runs'),
    slowedUntil: timestamp('slowed_until', { withTimezone: true })
  },
  table => [
    index('searches_workspace_id_idx').on(table.workspaceId),
    index('searches_email_next_at_idx').on(table.emailNextAt),
    // Its migration lets go of the client alone, which this cannot say: the workspace stays.
    foreignKey({ name: 'searches_client_fk', columns: [table.clientId, table.workspaceId], foreignColumns: [clients.id, clients.workspaceId] }).onDelete('set null'),
    index('searches_client_id_idx').on(table.clientId),
    check('searches_client_alerts', sql`${table.clientId} is null or (${table.emailFrequency} is null and ${table.notifySince} is null)`),
    unique('searches_id_workspace_id_unique').on(table.id, table.workspaceId),
    check('searches_slowed', sql`(${table.emptyRuns} is null) = (${table.slowedUntil} is null) and ${table.emptyRuns} >= 1`),
    check('searches_min_score', sql`${table.minScore} between 0 and 100`),
    check('searches_has_phrases', sql`cardinality(${table.phrases}) >= 1`),
    check('searches_email_times', sql`(${table.emailFrequency} is null) = (${table.emailNextAt} is null) and (${table.emailFrequency} is null) = (${table.emailSince} is null) and (${table.emailFrequency} is not null or ${table.emailPausedAt} is null)`),
    check('searches_email_hour', sql`coalesce(${table.emailFrequency} in ('1d', '7d'), false) = (${table.emailHour} is not null and ${table.emailTimeZone} is not null) and ${table.emailHour} between 0 and 23`),
    check('searches_email_weekday', sql`coalesce(${table.emailFrequency} = '7d', false) = (${table.emailWeekday} is not null) and ${table.emailWeekday} between 0 and 6`)
  ]
);

/** How a workspace is told of new finds. */
export const alertChannel = pgEnum('alert_channel', ['email', 'push', 'telegram']);

/**
 * One message that tells a workspace of new finds, recorded with them before it is sent. `attempted_at` is set just
 * before each try and cleared when the try is refused, so a message whose sender stopped midway is never sent twice.
 * `failed_at` is set once no try is left.
 */
export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** What it tells of: a search's new finds, a client's tasks of a day, or the new listings of a watched map search. */
    searchId: uuid('search_id').references(() => searches.id, { onDelete: 'set null' }),
    clientId: uuid('client_id'),
    watchId: uuid('watch_id').references((): AnyPgColumn => mapWatches.searchId, { onDelete: 'set null' }),
    channel: alertChannel('channel').notNull(),
    createdAt: createdAt(),
    attemptedAt: timestamp('attempted_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true })
  },
  table => [
    index('notifications_workspace_id_idx').on(table.workspaceId),
    index('notifications_search_id_idx').on(table.searchId, table.createdAt),
    // Its migration lets go of the client alone, which this cannot say: the workspace stays.
    foreignKey({ name: 'notifications_client_fk', columns: [table.clientId, table.workspaceId], foreignColumns: [clients.id, clients.workspaceId] }).onDelete('set null'),
    index('notifications_client_id_idx').on(table.clientId),
    index('notifications_watch_id_idx').on(table.watchId),
    check('notifications_one_teller', sql`num_nonnulls(${table.searchId}, ${table.clientId}, ${table.watchId}) <= 1`),
    check('notifications_sent_or_failed', sql`${table.sentAt} is null or (${table.attemptedAt} is not null and ${table.failedAt} is null)`)
  ]
);

/** The finds a message tells of. Each find is told of once on each channel, whichever search it is for. */
export const notificationFinds = pgTable(
  'notification_finds',
  {
    workspaceId: uuid('workspace_id').notNull(),
    findId: uuid('find_id').notNull(),
    channel: alertChannel('channel').notNull(),
    notificationId: uuid('notification_id')
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' })
  },
  table => [
    primaryKey({ columns: [table.workspaceId, table.findId, table.channel] }),
    index('notification_finds_notification_id_idx').on(table.notificationId),
    foreignKey({ name: 'notification_finds_workspace_find_fk', columns: [table.workspaceId, table.findId], foreignColumns: [workspaceFinds.workspaceId, workspaceFinds.findId] }).onDelete('cascade')
  ]
);

/**
 * One provider call plan, run on a schedule. Searches that ask the same thing of the same provider as often share it
 * by `hash` when they run on the app's keys (`workspace_id` null); a workspace on its own keys has its own. Each run
 * covers the time from `covered_until` to its slot. A free source's query is shared by every workspace; Bluesky's is
 * matched against the live stream instead of run.
 */
export const queries = pgTable(
  'queries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    hash: text('hash').notNull().unique(),
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<QueryProvider>().notNull(),
    text: text('text').notNull(),
    language: searchLanguage('language').notNull().default(DEFAULT_LANGUAGE),
    exclusions: text('exclusions').array().notNull(),
    sites: text('sites').array().$type<SiteId[]>().notNull(),
    /** The subreddits it also looks in on their own. Null on a query from before queries could. */
    subreddits: text('subreddits').array(),
    frequency: searchFrequency('frequency').notNull(),
    createdAt: createdAt(),
    coveredUntil: timestamp('covered_until', { withTimezone: true }).notNull(),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }).notNull()
  },
  table => [index('queries_next_run_at_idx').on(table.nextRunAt), check('queries_hash_is_sha256', sql`${table.hash} ~ '^[0-9a-f]{64}$'`)]
);

/**
 * Which queries each search runs. A link's own first run looks back over the search's look-back, once, or further when
 * the query it took the place of had left off before that, at `left_off_at`. When it `resumes` a query that had its first
 * run, as when a change of plan moves a search to other keys, it starts at `left_off_at` alone.
 */
export const searchQueries = pgTable(
  'search_queries',
  {
    searchId: uuid('search_id')
      .notNull()
      .references(() => searches.id, { onDelete: 'cascade' }),
    queryId: uuid('query_id')
      .notNull()
      .references(() => queries.id, { onDelete: 'cascade' }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull(),
    backfilledAt: timestamp('backfilled_at', { withTimezone: true }),
    leftOffAt: timestamp('left_off_at', { withTimezone: true }),
    resumes: boolean('resumes')
  },
  table => [primaryKey({ columns: [table.searchId, table.queryId] }), index('search_queries_query_id_idx').on(table.queryId)]
);

/** A run is skipped when no search on it can take its results, such as when none has the credits. */
export const runStatus = pgEnum('run_status', ['started', 'done', 'failed', 'skipped']);

/**
 * One run of a query, recorded before the provider is called, so a run a worker lost is still on record. A first run
 * is for one search (`search_id`); a scheduled run is for every search on the query. Each searches from `since` up to
 * the time it is made, which `until` holds once it is done.
 */
export const queryRuns = pgTable(
  'query_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    queryId: uuid('query_id')
      .notNull()
      .references(() => queries.id, { onDelete: 'cascade' }),
    searchId: uuid('search_id').references(() => searches.id, { onDelete: 'cascade' }),
    since: timestamp('since', { withTimezone: true }).notNull(),
    until: timestamp('until', { withTimezone: true }).notNull(),
    status: runStatus('status').notNull().default('started'),
    calls: integer('calls'),
    postsFetched: integer('posts_fetched'),
    finds: integer('finds'),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true })
  },
  table => [
    index('query_runs_query_id_idx').on(table.queryId, table.startedAt),
    check('query_runs_span', sql`${table.since} < ${table.until}`),
    check('query_runs_finished_when_ended', sql`(${table.status} = 'started') = (${table.finishedAt} is null)`)
  ]
);

/** A change to a workspace's credits: a grant is positive, a charge for a run or a reply idea negative, and so is what a month's unused plan credits took along. The balance is their sum. */
export const creditEntries = pgTable(
  'credit_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    amount: integer('amount').notNull(),
    reason: text('reason').notNull(),
    runId: uuid('run_id').references(() => queryRuns.id, { onDelete: 'set null' }),
    /** What was paid for a grant, such as a Stripe invoice, so no payment grants credits twice; null for a charge. */
    source: text('source').unique(),
    /** When what is left of a grant runs out; null for one that never does, such as a pack's. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** When what was left of it was taken back. */
    expiredAt: timestamp('expired_at', { withTimezone: true }),
    /** When what is left of a month was taken back for its payment was refunded, also when it had run out before. */
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    /** What the workspace had been charged in all when a grant that runs out was added: what it is charged on top comes off that grant first. */
    chargedBefore: integer('charged_before'),
    createdAt: createdAt()
  },
  table => [
    index('credit_entries_workspace_id_idx').on(table.workspaceId),
    index('credit_entries_run_id_idx').on(table.runId),
    index('credit_entries_expires_at_idx').on(table.expiresAt).where(sql`${table.expiredAt} is null and ${table.expiresAt} is not null`),
    check('credit_entries_amount_not_zero', sql`${table.amount} <> 0`),
    check('credit_entries_only_grants_expire', sql`(${table.expiresAt} is null or ${table.amount} > 0) and (${table.expiredAt} is null or ${table.expiresAt} is not null) and (${table.expiresAt} is null) = (${table.chargedBefore} is null)`)
  ]
);

/** A workspace that has been to Stripe's checkout: who it is to Stripe, which holds everything else on how it pays, and its monthly plan as Stripe last gave it. */
export const billingAccounts = pgTable(
  'billing_accounts',
  {
    workspaceId: uuid('workspace_id')
      .primaryKey()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    customerId: text('customer_id').notNull().unique(),
    /** Its monthly plan's subscription; null until it first subscribes. */
    subscriptionId: text('subscription_id').unique(),
    /** Stripe's own word for how the subscription stands, such as active or past_due. */
    subscriptionStatus: text('subscription_status'),
    /** When the month paid for is over. */
    renewsAt: timestamp('renews_at', { withTimezone: true }),
    /** When the plan ends, once its user canceled it. */
    endsAt: timestamp('ends_at', { withTimezone: true }),
    /** The pack automatic top-up buys, the credits it buys it below, and how many it buys a month at most, as the user last set them. */
    topUpPack: text('top_up_pack').$type<PackId>(),
    topUpBelow: integer('top_up_below'),
    topUpMost: integer('top_up_most'),
    /** Since when automatic top-up is on; null while it is off. */
    topUpSince: timestamp('top_up_since', { withTimezone: true }),
    createdAt: createdAt()
  },
  table => [
    check('billing_accounts_subscription_whole', sql`(${table.subscriptionId} is null) = (${table.subscriptionStatus} is null) and (${table.subscriptionId} is null) = (${table.renewsAt} is null)`),
    check('billing_accounts_top_up_whole', sql`(${table.topUpPack} is null) = (${table.topUpBelow} is null) and (${table.topUpPack} is null) = (${table.topUpMost} is null) and (${table.topUpSince} is null or ${table.topUpPack} is not null)`)
  ]
);

export const checkoutOutcome = pgEnum('checkout_outcome', ['paid', 'expired', 'failed', 'refunded']);

/** A visit to Stripe's checkout to buy one product or to save a card, recorded before Stripe is asked for it. A workspace has at most one open for each product. */
export const checkouts = pgTable(
  'checkouts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    product: text('product').$type<Purchase>().notNull(),
    /** Stripe's id for it; null until Stripe gave one. */
    sessionId: text('session_id').unique(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    outcome: checkoutOutcome('outcome'),
    closedAt: timestamp('closed_at', { withTimezone: true })
  },
  table => [
    index('checkouts_workspace_id_idx').on(table.workspaceId),
    uniqueIndex('checkouts_one_open').on(table.workspaceId, table.product).where(sql`${table.closedAt} is null`),
    check('checkouts_closed_with_outcome', sql`(${table.outcome} is null) = (${table.closedAt} is null)`)
  ]
);

/** A pack automatic top-up buys with the workspace's saved card, recorded before Stripe is asked to charge it. A workspace has at most one going. */
export const topUps = pgTable(
  'top_ups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    pack: text('pack').$type<PackId>().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    /** When a worker last set out to charge the card. */
    chargingAt: timestamp('charging_at', { withTimezone: true }),
    /** Expired when it was not needed any more before the card was charged. */
    outcome: checkoutOutcome('outcome'),
    closedAt: timestamp('closed_at', { withTimezone: true })
  },
  table => [
    index('top_ups_workspace_id_idx').on(table.workspaceId, table.startedAt),
    uniqueIndex('top_ups_one_open').on(table.workspaceId).where(sql`${table.closedAt} is null`),
    check('top_ups_closed_with_outcome', sql`(${table.outcome} is null) = (${table.closedAt} is null)`)
  ]
);

/** The places of the lifetime plan: one for each workspace that has it, or that holds it while its checkout is open. */
export const lifetimePlaces = pgTable(
  'lifetime_places',
  {
    number: integer('number').primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .unique()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    createdAt: createdAt()
  },
  table => [check('lifetime_places_number', sql`${table.number} between 1 and ${sql.raw(String(LIFETIME_PLACES))}`)]
);

/**
 * A suggested reply to a find, written when its workspace first asks for one and kept, so asking again costs nothing.
 * Recorded with its charge before Claude is called: `text` is null while it is being written.
 */
export const replyIdeas = pgTable(
  'reply_ideas',
  {
    workspaceId: uuid('workspace_id').notNull(),
    findId: uuid('find_id').notNull(),
    text: text('text'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    writtenAt: timestamp('written_at', { withTimezone: true }),
    /** What it took, given back when Claude writes none; null when the workspace's plan takes no credits for it. */
    chargeId: uuid('charge_id').references(() => creditEntries.id, { onDelete: 'set null' })
  },
  table => [
    primaryKey({ columns: [table.workspaceId, table.findId] }),
    foreignKey({ name: 'reply_ideas_find_score_fk', columns: [table.workspaceId, table.findId], foreignColumns: [findScores.workspaceId, findScores.findId] }).onDelete('cascade'),
    // Deleting a charge looks for the reply ideas that name it.
    index('reply_ideas_charge_id_idx').on(table.chargeId),
    check('reply_ideas_written_with_text', sql`(${table.text} is null) = (${table.writtenAt} is null)`)
  ]
);

/** Paid search calls, X posts read and credits charged, per workspace, provider and UTC day. */
export const usageDays = pgTable(
  'usage_days',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    provider: text('provider').$type<UsedProvider>().notNull(),
    calls: integer('calls').notNull(),
    postsFetched: integer('posts_fetched').notNull(),
    credits: integer('credits').notNull()
  },
  table => [
    primaryKey({ columns: [table.workspaceId, table.day, table.provider] }),
    check('usage_days_not_negative', sql`${table.calls} >= 0 and ${table.postsFetched} >= 0 and ${table.credits} >= 0`)
  ]
);

/**
 * The part of `usage_days` that each search took, per UTC day. A query that several searches of a workspace share counts
 * on the one of them it was run for. What a search took goes with it when it is deleted, and stays in `usage_days`.
 */
export const searchUsageDays = pgTable(
  'search_usage_days',
  {
    searchId: uuid('search_id')
      .notNull()
      .references(() => searches.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    calls: integer('calls').notNull(),
    postsFetched: integer('posts_fetched').notNull(),
    credits: integer('credits').notNull()
  },
  table => [
    primaryKey({ columns: [table.searchId, table.day] }),
    check('search_usage_days_not_negative', sql`${table.calls} >= 0 and ${table.postsFetched} >= 0 and ${table.credits} >= 0`)
  ]
);

/** Where a live stream the worker reads left off, so a restarted worker picks up from there. */
export const streamCursors = pgTable(
  'stream_cursors',
  {
    stream: text('stream').primaryKey(),
    cursor: bigint('cursor', { mode: 'number' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull()
  },
  table => [check('stream_cursors_cursor_not_negative', sql`${table.cursor} >= 0`)]
);

export const businessSource = pgEnum('business_source', BUSINESS_SOURCES);
export const websiteKind = pgEnum('website_kind', WEBSITE_KINDS);
export const leadStatus = pgEnum('lead_status', LEAD_STATUSES);
export const openingHire = pgEnum('opening_hire', HIRES);
export const mapOutcome = pgEnum('map_outcome', MAP_OUTCOMES);
export const websiteState = pgEnum('website_state', WEBSITE_STATES);
export const checkOutcome = pgEnum('check_outcome', CHECK_OUTCOMES);
export const lookOutcome = pgEnum('look_outcome', LOOK_OUTCOMES);

/** A workspace's search for businesses of a kind in a place, or for remote job openings for a service in a country. While it runs, `run_id` names the run and `progressed_at` says when it last got on. */
export const mapSearches = pgTable(
  'map_searches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    source: businessSource('source').$type<SearchSource>().notNull(),
    /** The kind of business, or the service, and the place, in the user's words. For job openings the place is the name of the country, or on older searches a place that is not looked at any more. */
    kind: text('kind').notNull(),
    place: text('place').notNull(),
    /** For Instagram: the other words to look for, and the two-letter code of the country it is searched from. For job openings: the searches of Google Jobs, and the country. */
    words: text('words').array(),
    country: text('country'),
    /** For job openings: the kinds of business whose openings count, none for any. */
    businessTypes: text('business_types').array(),
    /** How many businesses one run may get at most. */
    most: integer('most').notNull(),
    createdAt: createdAt(),
    runId: uuid('run_id'),
    progressedAt: timestamp('progressed_at', { withTimezone: true }),
    /** The credits set aside for the run; null when it takes none. */
    holdId: uuid('hold_id'),
    /** The place as the source names it. */
    area: text('area'),
    /** Of the run that goes on, or else of the last: how many paid calls got businesses, how many credits it took and how many businesses the workspace did not have. */
    calls: integer('calls').notNull().default(0),
    taken: integer('taken').notNull().default(0),
    added: integer('added').notNull().default(0),
    /** How the last run ended, and when; null before the first has. */
    outcome: mapOutcome('outcome'),
    ranAt: timestamp('ran_at', { withTimezone: true })
  },
  table => [
    index('map_searches_workspace_id_idx').on(table.workspaceId),
    index('map_searches_progressed_at_idx').on(table.progressedAt),
    check('map_searches_running', sql`(${table.runId} is null) = (${table.progressedAt} is null) and (${table.runId} is not null or ${table.holdId} is null)`),
    check('map_searches_ran', sql`(${table.outcome} is null) = (${table.ranAt} is null)`),
    check('map_searches_most', sql`${table.most} between 1 and ${sql.raw(String(Math.max(...MOST_BUSINESSES)))}`),
    // Named by the sources that were there before job openings, since a migration cannot use a value it has just added.
    check('map_searches_words', sql`(${table.source} = 'google') = (${table.words} is null) and (${table.source} = 'google') = (${table.country} is null)`),
    check('map_searches_business_types', sql`(${table.source} in ('google', 'instagram')) = (${table.businessTypes} is null)`),
    check('map_searches_not_negative', sql`${table.calls} >= 0 and ${table.taken} >= 0 and ${table.added} >= 0`)
  ]
);

/** A remote job opening for a freelancer or an agency that a workspace's search found on Google Jobs. The ad's own text is never kept. */
export const openings = pgTable(
  'openings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The search that found it first; null once that is deleted. */
    searchId: uuid('search_id').references(() => mapSearches.id, { onDelete: 'set null' }),
    /** A hash of its employer, title and location, by which it is known when it is found again. */
    key: text('key').notNull(),
    title: text('title').notNull(),
    company: text('company').notNull(),
    location: text('location'),
    /** A page to apply on, and the name of the site it is on. */
    url: text('url').notNull(),
    board: text('board'),
    hires: openingHire('hires').array().notNull(),
    /** What Claude says of it: the kind of business that hires, the pay as the ad gives it, and what is wanted. */
    business: text('business'),
    pay: text('pay'),
    summary: text('summary').notNull(),
    postedAt: timestamp('posted_at', { withTimezone: true }),
    status: leadStatus('status').notNull().default('new'),
    createdAt: createdAt(),
    /** When a search last found it. */
    seenAt: timestamp('seen_at', { withTimezone: true }).notNull()
  },
  table => [
    unique('openings_workspace_key_unique').on(table.workspaceId, table.key),
    index('openings_search_id_idx').on(table.searchId),
    index('openings_seen_at_idx').on(table.seenAt),
    check('openings_hires', sql`cardinality(${table.hires}) > 0`)
  ]
);

/** A business as its source last gave it, kept once for every workspace that has it. */
export const businesses = pgTable(
  'businesses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    source: businessSource('source').notNull(),
    /** Its id there: Google's place ID, its Instagram username in lower case, or the homepage that was typed. */
    sourceId: text('source_id').notNull(),
    name: text('name').notNull(),
    /** What it does, as the source names it, such as Plumber. */
    category: text('category'),
    address: text('address'),
    phone: text('phone'),
    email: text('email'),
    /** The town it says it is in, for one without an address. */
    city: text('city'),
    website: text('website'),
    websiteKind: websiteKind('website_kind').notNull(),
    /** The address of its own website without what comes after a ? or #, which is how its check is found. Null for one too long to index. */
    homepage: text('homepage').generatedAlwaysAs(sql`case when website_kind = 'own' and length(website) <= 2000 then split_part(split_part(website, '#', 1), '?', 1) end`),
    rating: doublePrecision('rating'),
    reviews: integer('reviews').notNull(),
    /** Whether the source says it closed, for now or for good. */
    closed: boolean('closed').notNull(),
    /** Whether the source says it is still to open. Null for one read before this was asked. */
    opening: boolean('opening'),
    createdAt: createdAt(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull()
  },
  table => [
    unique('businesses_source_id_unique').on(table.source, table.sourceId),
    index('businesses_fetched_at_idx').on(table.fetchedAt),
    index('businesses_homepage_idx').on(table.homepage),
    check('businesses_reviews', sql`${table.reviews} >= 0`),
    check('businesses_website', sql`(${table.website} is null) = (${table.websiteKind} = 'none')`)
  ]
);

/** A homepage as it was last checked, kept once for every business it is the website of. */
export const websites = pgTable(
  'websites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    homepage: text('homepage').notNull().unique(),
    state: websiteState('state').notNull(),
    /** How bad its design is, from 0 to 100, and why; null and none unless it was scored. */
    score: integer('score'),
    reasons: text('reasons').array().notNull(),
    /** Its top as a computer and as a phone shows it, as JPEG files; null when it did not open. */
    desktop: bytea('desktop'),
    phone: bytea('phone'),
    checkedAt: timestamp('checked_at', { withTimezone: true }).notNull()
  },
  table => [
    index('websites_checked_at_idx').on(table.checkedAt),
    check('websites_score', sql`(${table.score} is null) = (${table.state} <> 'scored') and ${table.score} between 0 and 100`),
    check('websites_pictures', sql`(${table.desktop} is null) = (${table.phone} is null) and (${table.desktop} is null) = (${table.state} in ('elsewhere', 'unreached', 'down'))`)
  ]
);

/** A check of websites a workspace asked for: what is left to look at, and what it took. */
export const websiteChecks = pgTable(
  'website_checks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The credits set aside for it while it runs; null when it takes none. */
    holdId: uuid('hold_id'),
    total: integer('total').notNull(),
    /** The homepages it has not looked at yet, in the order it does. */
    remaining: text('remaining').array().notNull(),
    taken: integer('taken').notNull().default(0),
    createdAt: createdAt(),
    progressedAt: timestamp('progressed_at', { withTimezone: true }).notNull(),
    /** How it ended; null while it runs. */
    outcome: checkOutcome('outcome')
  },
  table => [
    index('website_checks_workspace_id_idx').on(table.workspaceId),
    uniqueIndex('website_checks_running_unique').on(table.workspaceId).where(sql`${table.outcome} is null`),
    check('website_checks_ended', sql`${table.outcome} is null or ${table.holdId} is null`),
    check('website_checks_counts', sql`${table.total} > 0 and ${table.taken} >= 0 and cardinality(${table.remaining}) <= ${table.total}`)
  ]
);

/** The map searches whose place is looked through each day for businesses that were not on the map before. */
export const mapWatches = pgTable(
  'map_watches',
  {
    searchId: uuid('search_id')
      .primaryKey()
      .references(() => mapSearches.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** How many new listings one look may get at most. */
    most: integer('most').notNull(),
    /** Where the place is, once it was found. */
    box: jsonb('box').$type<Box>(),
    createdAt: createdAt(),
    /** When it had seen every business there once: those it sees first after this are new. */
    since: timestamp('since', { withTimezone: true }),
    /** When the next look begins; null when no other can help. */
    nextLookAt: timestamp('next_look_at', { withTimezone: true }),
    lookId: uuid('look_id'),
    progressedAt: timestamp('progressed_at', { withTimezone: true }),
    /** The credits set aside for the look; null when it takes none. */
    holdId: uuid('hold_id'),
    /** Since when its new listings are told of on the owner's devices and Telegram chat, and by email; null while they are not. */
    notifySince: timestamp('notify_since', { withTimezone: true }),
    emailSince: timestamp('email_since', { withTimezone: true }),
    /** What the links in its emails that turn them off carry, so they work without signing in. */
    emailKey: uuid('email_key').unique().defaultRandom(),
    /** Of the look that goes on, or else of the last: how many businesses it paid for, how many credits it took and how many new listings it found. */
    calls: integer('calls').notNull().default(0),
    taken: integer('taken').notNull().default(0),
    added: integer('added').notNull().default(0),
    /** How the last look ended, and when; null before the first has. */
    outcome: lookOutcome('outcome'),
    lookedAt: timestamp('looked_at', { withTimezone: true })
  },
  table => [
    index('map_watches_workspace_id_idx').on(table.workspaceId),
    index('map_watches_next_look_at_idx').on(table.nextLookAt),
    index('map_watches_progressed_at_idx').on(table.progressedAt),
    check('map_watches_looking', sql`(${table.lookId} is null) = (${table.progressedAt} is null) and (${table.lookId} is not null or ${table.holdId} is null)`),
    check('map_watches_looked', sql`(${table.outcome} is null) = (${table.lookedAt} is null)`),
    check('map_watches_counts', sql`${table.most} > 0 and ${table.calls} >= 0 and ${table.taken} >= 0 and ${table.added} >= 0`)
  ]
);

/** The businesses a watched search saw on the map, by their ids there. */
export const mapSightings = pgTable(
  'map_sightings',
  {
    searchId: uuid('search_id')
      .notNull()
      .references(() => mapWatches.searchId, { onDelete: 'cascade' }),
    sourceId: text('source_id').notNull()
  },
  table => [primaryKey({ columns: [table.searchId, table.sourceId] })]
);

/** The businesses a workspace has, with the map search that brought each first and where it stands with it. */
export const workspaceBusinesses = pgTable(
  'workspace_businesses',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    businessId: uuid('business_id')
      .notNull()
      .references(() => businesses.id, { onDelete: 'cascade' }),
    /** Null once that search is deleted. */
    searchId: uuid('search_id').references(() => mapSearches.id, { onDelete: 'set null' }),
    status: leadStatus('status').notNull().default('new'),
    createdAt: createdAt(),
    /** When a look for new listings first saw it, for one that was new on the map. */
    listedAt: timestamp('listed_at', { withTimezone: true })
  },
  table => [primaryKey({ columns: [table.workspaceId, table.businessId] }), index('workspace_businesses_business_id_idx').on(table.businessId), index('workspace_businesses_search_id_idx').on(table.searchId)]
);

/** The new listings a message tells of. Each is told of once on each channel, whichever watch saw it. */
export const notificationBusinesses = pgTable(
  'notification_businesses',
  {
    workspaceId: uuid('workspace_id').notNull(),
    businessId: uuid('business_id').notNull(),
    channel: alertChannel('channel').notNull(),
    notificationId: uuid('notification_id')
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' })
  },
  table => [
    primaryKey({ columns: [table.workspaceId, table.businessId, table.channel] }),
    index('notification_businesses_notification_id_idx').on(table.notificationId),
    foreignKey({ name: 'notification_businesses_workspace_business_fk', columns: [table.workspaceId, table.businessId], foreignColumns: [workspaceBusinesses.workspaceId, workspaceBusinesses.businessId] }).onDelete('cascade')
  ]
);
