import { sql } from 'drizzle-orm';
import { check, index, integer, pgEnum, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** The account that owns all data. Every row a user can see belongs to one workspace. */
export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

/** A public post, job or gig, stored once by its normalised URL and shared by every workspace that finds it. */
export const finds = pgTable(
  'finds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    url: text('url').notNull(),
    urlHash: text('url_hash').notNull().unique(),
    site: text('site').notNull(),
    title: text('title').notNull(),
    snippet: text('snippet').notNull(),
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
    notes: text('notes'),
    valueWonCents: integer('value_won_cents'),
    savedAt: timestamp('saved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  table => [
    primaryKey({ columns: [table.workspaceId, table.findId] }),
    index('workspace_finds_find_id_idx').on(table.findId),
    index('workspace_finds_saved_idx').on(table.workspaceId, table.savedAt).where(sql`${table.savedAt} is not null`),
    check('workspace_finds_value_won_not_negative', sql`${table.valueWonCents} >= 0`)
  ]
);
