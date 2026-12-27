import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { LIFETIME_PLACES } from '../../pricing.js';
import { appConnection } from '../testing/database.js';
import { newMapSearch } from '../testing/businesses.js';
import { newFind as insertFind, newWorkspace as insertWorkspace, randomHash as hash } from '../testing/finds.js';
import { uniqueKind } from '../testing/jobs.js';
import { single } from './rows.js';
import { accessLogs, actions, communities, communityPosts, expiredFinds, finds, jobs, lifetimePlaces, mapWatches, securityIncidents, users, workspaceFinds, workspaces } from './schema.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const pgCode = (promise: Promise<unknown>) =>
  promise.then(
    () => 'no error',
    (error: unknown) => {
      const cause = (error as { cause?: { code?: string } }).cause ?? (error as { code?: string });
      return cause.code;
    }
  );

const newFind = (urlHash = hash()) => insertFind(db, { urlHash });
const newWorkspace = () => insertWorkspace(db);

describe('finds', () => {
  it('stores a URL once: a second find with the same URL hash is refused', async () => {
    const urlHash = hash();
    await newFind(urlHash);
    expect(await pgCode(newFind(urlHash))).toBe('23505');
  });

  it('refuses a URL hash that is not a lower-case SHA-256 hex digest', async () => {
    for (const bad of ['abc', hash().toUpperCase(), `${hash()}0`, 'g'.repeat(64)]) {
      expect(await pgCode(newFind(bad))).toBe('23514');
    }
  });

  it('records when it was first seen', async () => {
    const before = Date.now();
    const find = await newFind();
    expect(find.firstSeenAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(find.publishedAt).toBeNull();
  });
});

describe('workspace finds', () => {
  it('starts new and unsaved, and keeps status, notes, value won and saved time per workspace', async () => {
    const [find, first, second] = [await newFind(), await newWorkspace(), await newWorkspace()];
    await db.insert(workspaceFinds).values([
      { workspaceId: first.id, findId: find.id },
      { workspaceId: second.id, findId: find.id, status: 'won', notes: 'Signed', valueWonCents: 250_000, savedAt: new Date() }
    ]);
    const rows = await db.select().from(workspaceFinds).where(eq(workspaceFinds.findId, find.id));
    const byWorkspace = new Map(rows.map(row => [row.workspaceId, row]));
    expect(byWorkspace.get(first.id)).toMatchObject({ status: 'new', notes: null, valueWonCents: null, savedAt: null });
    expect(byWorkspace.get(second.id)).toMatchObject({ status: 'won', notes: 'Signed', valueWonCents: 250_000 });
    expect(byWorkspace.get(second.id)?.savedAt).toBeInstanceOf(Date);
  });

  it('refuses a negative value won and an unknown status', async () => {
    const [find, workspace] = [await newFind(), await newWorkspace()];
    expect(await pgCode(db.insert(workspaceFinds).values({ workspaceId: workspace.id, findId: find.id, valueWonCents: -1 }))).toBe('23514');
    expect(await pgCode(pool.query('insert into workspace_finds (workspace_id, find_id, status) values ($1, $2, $3)', [workspace.id, find.id, 'archived']))).toBe('22P02');
  });

  it('allows one row per workspace and find', async () => {
    const [find, workspace] = [await newFind(), await newWorkspace()];
    await db.insert(workspaceFinds).values({ workspaceId: workspace.id, findId: find.id });
    expect(await pgCode(db.insert(workspaceFinds).values({ workspaceId: workspace.id, findId: find.id }))).toBe('23505');
  });

  it('keeps a saved find: deleting the find it points to is refused', async () => {
    const [find, workspace] = [await newFind(), await newWorkspace()];
    await db.insert(workspaceFinds).values({ workspaceId: workspace.id, findId: find.id, savedAt: new Date() });
    expect(await pgCode(db.delete(finds).where(eq(finds.id, find.id)))).toBe('23503');
    expect(await db.select().from(finds).where(eq(finds.id, find.id))).toHaveLength(1);
  });

  it('deletes a workspace with its own rows and leaves the shared find', async () => {
    const [find, workspace] = [await newFind(), await newWorkspace()];
    await db.insert(workspaceFinds).values({ workspaceId: workspace.id, findId: find.id, savedAt: new Date() });
    await db.delete(workspaces).where(eq(workspaces.id, workspace.id));
    expect(await db.select().from(workspaceFinds).where(eq(workspaceFinds.workspaceId, workspace.id))).toEqual([]);
    expect(await db.select().from(finds).where(eq(finds.id, find.id))).toHaveLength(1);
  });

  it('refuses a row for a workspace or find that does not exist', async () => {
    const [find, workspace] = [await newFind(), await newWorkspace()];
    expect(await pgCode(db.insert(workspaceFinds).values({ workspaceId: randomUUID(), findId: find.id }))).toBe('23503');
    expect(await pgCode(db.insert(workspaceFinds).values({ workspaceId: workspace.id, findId: randomUUID() }))).toBe('23503');
  });
});

describe('ordinary posts and actions', () => {
  const newCommunity = async (workspaceId: string) => single(await db.insert(communities).values({ workspaceId, key: 'x.com', ratio: 5 }).returning({ id: communities.id })).id;
  const post = (of: { workspaceId: string; communityId: string }, urlHash = hash()) => db.insert(communityPosts).values({ ...of, url: 'https://x.com/ana/status/1', urlHash, summary: 'Asks.' }).returning({ id: communityPosts.id });

  it('refuses a post in another workspace’s community, and the same link twice in one', async () => {
    const [{ id: workspaceId }, other] = [await newWorkspace(), await newWorkspace()];
    const own = { workspaceId, communityId: await newCommunity(workspaceId) };
    const urlHash = hash();
    expect(await pgCode(post({ ...own, workspaceId: other.id }, urlHash))).toBe('23503');
    await post(own, urlHash);
    expect(await pgCode(post(own, urlHash))).toBe('23505');
    await post({ workspaceId: other.id, communityId: await newCommunity(other.id) }, urlHash);
  });

  it('refuses an action on both a find and a post, on neither, and on another workspace’s post', async () => {
    const [{ id: workspaceId }, other, find] = [await newWorkspace(), await newWorkspace(), await newFind()];
    const { id: postId } = single(await post({ workspaceId, communityId: await newCommunity(workspaceId) }));
    await db.insert(workspaceFinds).values({ workspaceId, findId: find.id });
    const act = (on: { workspaceId: string; findId?: string; postId?: string }) => pgCode(db.insert(actions).values({ ...on, type: 'comment', doneAt: new Date() }));
    expect(await act({ workspaceId, findId: find.id, postId })).toBe('23514');
    expect(await act({ workspaceId })).toBe('23514');
    expect(await act({ workspaceId: other.id, postId })).toBe('23503');
    expect([await act({ workspaceId, postId }), await act({ workspaceId, findId: find.id })]).toEqual(['no error', 'no error']);
  });
});

describe('lifetime places', () => {
  it('refuses one that is not for sale', async () => {
    for (const number of [0, LIFETIME_PLACES + 1]) expect(await pgCode(db.insert(lifetimePlaces).values({ number, workspaceId: (await newWorkspace()).id }))).toBe('23514');
  });
});

describe('LGPD records', () => {
  it('refuses an expired-find hash that is not a lower-case SHA-256 hex digest', async () => {
    for (const bad of ['abc', hash().toUpperCase(), `${hash()}0`]) expect(await pgCode(db.insert(expiredFinds).values({ urlHash: bad, expiredAt: new Date() }))).toBe('23514');
    expect(await pgCode(db.insert(expiredFinds).values({ urlHash: hash(), expiredAt: new Date() }))).toBe('no error');
  });

  it('keeps an incident consistent: a reason for each decision, a notice only when reporting, no negative count', async () => {
    const incident = { summary: 'Leak', discoveredAt: new Date(), dataAffected: 'Emails', risks: 'Phishing', measures: 'Closed' };
    expect(await pgCode(db.insert(securityIncidents).values({ ...incident, decision: 'no_report' }))).toBe('23514');
    expect(await pgCode(db.insert(securityIncidents).values({ ...incident, decision: 'no_report', decisionReason: 'Low risk', reportedToAnpdAt: new Date() }))).toBe('23514');
    expect(await pgCode(db.insert(securityIncidents).values({ ...incident, peopleAffected: -1 }))).toBe('23514');
    expect(await pgCode(db.insert(securityIncidents).values({ ...incident, decision: 'report', decisionReason: 'Emails at risk', reportedToAnpdAt: new Date(), peopleAffected: 0 }))).toBe('no error');
  });

  it('refuses an incident whose times are out of order or whose text is blank', async () => {
    const discoveredAt = new Date('2026-12-10T12:00:00Z');
    const [before, after] = [new Date(discoveredAt.getTime() - 1), new Date(discoveredAt.getTime() + 1)];
    const incident = { summary: 'Leak', discoveredAt, dataAffected: 'Emails', risks: 'Phishing', measures: 'Closed' };
    const reported = { decision: 'report' as const, decisionReason: 'Emails at risk' };
    const refused = [
      { occurredAt: after },
      { ...reported, reportedToAnpdAt: before },
      { usersNotifiedAt: before },
      ...['summary', 'dataAffected', 'risks', 'measures', 'delayReason'].map(field => ({ [field]: ' \t\n' })),
      { decision: 'no_report' as const, decisionReason: '  ' }
    ];
    for (const bad of refused) expect(await pgCode(db.insert(securityIncidents).values({ ...incident, ...bad })), JSON.stringify(bad)).toBe('23514');
    const onTheEdges = { ...incident, ...reported, occurredAt: discoveredAt, reportedToAnpdAt: discoveredAt, usersNotifiedAt: discoveredAt, delayReason: 'Found on a weekend' };
    expect(await pgCode(db.insert(securityIncidents).values(onTheEdges))).toBe('no error');
  });

  it('keeps the access log of an account after the account is deleted, for its legal hold', async () => {
    const [user] = await db.insert(users).values({ email: `gone-${randomUUID()}@clientsearch.example` }).returning();
    await db.insert(accessLogs).values({ userId: user!.id, ip: '203.0.113.9', method: 'GET', route: '/app' });
    await db.delete(users).where(eq(users.id, user!.id));
    expect(await db.select({ ip: accessLogs.ip }).from(accessLogs).where(eq(accessLogs.userId, user!.id))).toEqual([{ ip: '203.0.113.9' }]);
  });
});

describe('job queue', () => {
  it('keeps a lease whole: a running job holds both its worker and its end, and no other job holds either', async () => {
    const later = new Date('2999-01-01T00:00:00.000Z');
    const job = () => ({ kind: uniqueKind(), payload: {}, runAt: new Date(), maxAttempts: 5 });
    const finished = { finishedAt: new Date() };
    const refused = [
      { status: 'running' as const },
      { status: 'running' as const, lockedBy: 'w' },
      { status: 'running' as const, lockedUntil: later },
      { status: 'queued' as const, lockedBy: 'w' },
      { status: 'queued' as const, lockedUntil: later },
      { status: 'queued' as const, lockedBy: 'w', lockedUntil: later },
      { status: 'done' as const, ...finished, lockedBy: 'w' },
      { status: 'failed' as const, ...finished, lockedUntil: later }
    ];
    for (const bad of refused) expect(await pgCode(db.insert(jobs).values({ ...job(), ...bad })), JSON.stringify(bad)).toBe('23514');
    for (const good of [{ status: 'running' as const, lockedBy: 'w', lockedUntil: later }, { status: 'queued' as const }, { status: 'done' as const, ...finished }]) {
      expect(await pgCode(db.insert(jobs).values({ ...job(), ...good })), JSON.stringify(good)).toBe('no error');
    }
  });
});

describe('watched map searches', () => {
  it('keeps a look whole, an outcome with its time, and counts that can be', async () => {
    const { id: workspaceId } = await newWorkspace();
    const watch = async (fields: Partial<typeof mapWatches.$inferInsert>) => db.insert(mapWatches).values({ searchId: (await newMapSearch(db, workspaceId)).id, workspaceId, most: 5, ...fields });
    // Far ahead, so that no sweep of another test takes it for a lost look.
    const progressedAt = new Date('9999-01-01T00:00:00.000Z');
    const refused = {
      map_watches_looking: [{ lookId: randomUUID() }, { progressedAt }, { holdId: randomUUID() }],
      map_watches_looked: [{ outcome: 'done' as const }, { lookedAt: new Date() }],
      map_watches_counts: [{ most: 0 }, { calls: -1 }, { taken: -1 }, { added: -1 }]
    };
    for (const [constraint, rows] of Object.entries(refused)) {
      for (const bad of rows) await expect(watch(bad), JSON.stringify(bad)).rejects.toMatchObject({ cause: { code: '23514', constraint } });
    }
    for (const good of [{}, { lookId: randomUUID(), progressedAt }, { lookId: randomUUID(), progressedAt, holdId: randomUUID() }, { outcome: 'done' as const, lookedAt: new Date() }]) {
      expect(await pgCode(watch(good)), JSON.stringify(good)).toBe('no error');
    }
  });
});
