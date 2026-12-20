import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { finds, removals, workspaceFinds } from '../db/schema.js';
import { sha256Hex } from '../hash.js';
import { appConnection } from '../testing/database.js';
import { createUser } from '../auth/users.js';
import { newFind, newWorkspace, randomHash } from '../testing/finds.js';
import { uniqueEmail } from '../testing/auth.js';
import { captureLogs } from '../testing/log-capture.js';
import { confirmRemoval, pendingRemovals, rejectRemoval, removalHash, removalTarget, requestRemoval } from './removals.js';
import { normalizeUrl, urlHash } from './url.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const adminId = async () => (await createUser(db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date())).id;

describe('removalTarget', () => {
  it('reads an http or https link as one post, normalized', () => {
    expect(removalTarget('  HTTP://www.Reddit.com/r/pools/comments/1/x/?utm_source=share  ')).toEqual({ kind: 'url', normalized: 'https://reddit.com/r/pools/comments/1/x' });
  });

  it('reads anything else as a handle, lower-cased, without its @ or u/', () => {
    expect(removalTarget('  @Pool_Builder99 ')).toEqual({ kind: 'handle', normalized: 'pool_builder99' });
    expect(removalTarget('u/Some-One')).toEqual({ kind: 'handle', normalized: 'some-one' });
    expect(removalTarget('/u/someone')).toEqual({ kind: 'handle', normalized: 'someone' });
    expect(removalTarget('alice.bsky.social')).toEqual({ kind: 'handle', normalized: 'alice.bsky.social' });
    expect(removalTarget('@Ana@Mastodon.Social')).toEqual({ kind: 'handle', normalized: 'ana@mastodon.social' });
  });

  it('refuses a link it cannot read, a blank, and text that is no handle', () => {
    for (const value of ['', '   ', 'https://', 'http://', '@', 'two words', 'name@', 'name@host', 'a/b', 'name/u/other', '.dot', 'x'.repeat(101), 'javascript:alert(1)', 'ftp://example.org/x', '<script>']) {
      expect(removalTarget(value)).toBeUndefined();
    }
    expect(removalTarget('x'.repeat(100))).toEqual({ kind: 'handle', normalized: 'x'.repeat(100) });
  });

  it('gives a link the hash its find is stored under, and a handle the hash of its normalized form', async () => {
    await fc.assert(
      fc.asyncProperty(fc.webUrl({ withQueryParameters: true, withFragments: true }), async link => {
        const target = removalTarget(link);
        expect(target).toEqual({ kind: 'url', normalized: normalizeUrl(link) });
        expect(removalHash(target!)).toBe(urlHash(normalizeUrl(link)!));
      })
    );
    expect(removalHash({ kind: 'handle', normalized: 'someone' })).toBe(sha256Hex('someone'));
  });
});

const quiet = () => captureLogs().logger;
const removalRow = (hash: string) =>
  db.select({ kind: removals.kind, status: removals.status, target: removals.target, decidedBy: removals.decidedBy, decidedAt: removals.decidedAt }).from(removals).where(eq(removals.hash, hash));
const linkTarget = () => ({ kind: 'url' as const, normalized: `https://reddit.com/r/pools/comments/${crypto.randomUUID()}` });
const handleTarget = () => ({ kind: 'handle' as const, normalized: `someone-${crypto.randomUUID()}` });

async function savedEverywhere(normalized: string) {
  const find = await newFind(db, { urlHash: urlHash(normalized) });
  const [first, second] = [await newWorkspace(db), await newWorkspace(db)];
  await db.insert(workspaceFinds).values([
    { workspaceId: first.id, findId: find.id, savedAt: new Date() },
    { workspaceId: second.id, findId: find.id }
  ]);
  return find;
}

describe('requestRemoval', () => {
  it('holds a link for review with what was typed, and deletes nothing yet', async () => {
    const target = linkTarget();
    const find = await savedEverywhere(target.normalized);
    const logs = captureLogs();
    expect(await requestRemoval(db, logs.logger, target)).toEqual({ alreadyListed: false });
    expect(await removalRow(find.urlHash)).toEqual([{ kind: 'url', status: 'pending', target: target.normalized, decidedBy: null, decidedAt: null }]);
    expect(await db.select({ id: finds.id }).from(finds).where(eq(finds.id, find.id))).toEqual([{ id: find.id }]);
    expect(logs.lines()).toMatchObject([{ level: 30, msg: 'Removal requested', kind: 'url', alreadyListed: false }]);
    expect(logs.raw()).not.toContain('reddit.com');
    expect(logs.raw()).not.toContain(find.urlHash);
  });

  it('says a link or handle is already listed, whether it waits for review or was confirmed', async () => {
    const handle = handleTarget();
    expect(await requestRemoval(db, quiet(), handle)).toEqual({ alreadyListed: false });
    expect(await requestRemoval(db, quiet(), handle)).toEqual({ alreadyListed: true });
    await confirmRemoval(db, quiet(), removalHash(handle), await adminId());
    expect(await requestRemoval(db, quiet(), handle)).toEqual({ alreadyListed: true });
    expect(await removalRow(removalHash(handle))).toMatchObject([{ kind: 'handle', status: 'confirmed', target: null }]);
  });

  it('lists a request once when it arrives twice at the same time', async () => {
    const target = linkTarget();
    const results = await Promise.all([1, 2].map(() => requestRemoval(db, quiet(), target)));
    expect(results.map(result => result.alreadyListed).sort()).toEqual([false, true]);
    expect(await removalRow(urlHash(target.normalized))).toMatchObject([{ status: 'pending', target: target.normalized }]);
  });
});

describe('confirmRemoval', () => {
  it('deletes the find from every workspace, saved or not, keeps only the hash, and records who decided', async () => {
    const target = linkTarget();
    const find = await savedEverywhere(target.normalized);
    const other = await newFind(db);
    const keeper = await newWorkspace(db);
    await db.insert(workspaceFinds).values({ workspaceId: keeper.id, findId: other.id, savedAt: new Date() });
    await requestRemoval(db, quiet(), target);
    const admin = await adminId();
    const logs = captureLogs();
    const now = new Date('2026-12-19T12:00:00Z');
    expect(await confirmRemoval(db, logs.logger, find.urlHash, admin, now)).toEqual({ kind: 'url', findsDeleted: 1 });
    expect(await db.select().from(finds).where(eq(finds.id, find.id))).toEqual([]);
    expect(await db.select().from(workspaceFinds).where(eq(workspaceFinds.findId, find.id))).toEqual([]);
    expect(await db.select({ findId: workspaceFinds.findId }).from(workspaceFinds).where(eq(workspaceFinds.workspaceId, keeper.id))).toEqual([{ findId: other.id }]);
    expect(await removalRow(find.urlHash)).toEqual([{ kind: 'url', status: 'confirmed', target: null, decidedBy: admin, decidedAt: now }]);
    expect(logs.lines()).toMatchObject([{ level: 30, msg: 'Removal confirmed', kind: 'url', findsDeleted: 1, decidedBy: admin }]);
    expect(logs.raw()).not.toContain(find.urlHash);
  });

  it('deletes nothing for a handle, even one whose hash equals a stored find', async () => {
    const handle = handleTarget();
    const find = await newFind(db, { urlHash: sha256Hex(handle.normalized) });
    await requestRemoval(db, quiet(), handle);
    expect(await confirmRemoval(db, quiet(), removalHash(handle), await adminId())).toEqual({ kind: 'handle', findsDeleted: 0 });
    expect(await db.select({ id: finds.id }).from(finds).where(eq(finds.id, find.id))).toEqual([{ id: find.id }]);
  });

  it('finds nothing to confirm for an unknown or already decided request, and logs it', async () => {
    const target = linkTarget();
    await requestRemoval(db, quiet(), target);
    await confirmRemoval(db, quiet(), urlHash(target.normalized), await adminId());
    const logs = captureLogs();
    const admin = await adminId();
    for (const hash of [urlHash(target.normalized), randomHash()]) expect(await confirmRemoval(db, logs.logger, hash, admin)).toBeUndefined();
    expect(logs.lines()).toMatchObject([
      { level: 40, msg: 'Removal to decide not found', decidedBy: admin },
      { level: 40, msg: 'Removal to decide not found', decidedBy: admin }
    ]);
  });
});

describe('rejectRemoval', () => {
  it('takes a request off the list, so the post stays and can be asked about again', async () => {
    const target = linkTarget();
    const find = await savedEverywhere(target.normalized);
    await requestRemoval(db, quiet(), target);
    const admin = await adminId();
    const logs = captureLogs();
    expect(await rejectRemoval(db, logs.logger, find.urlHash, admin)).toEqual({ kind: 'url' });
    expect(await removalRow(find.urlHash)).toEqual([]);
    expect(await db.select({ id: finds.id }).from(finds).where(eq(finds.id, find.id))).toEqual([{ id: find.id }]);
    expect(logs.lines()).toMatchObject([{ level: 30, msg: 'Removal rejected', kind: 'url', decidedBy: admin }]);
    expect(await requestRemoval(db, quiet(), target)).toEqual({ alreadyListed: false });
  });

  it('never takes a confirmed removal off the list, and logs an unknown one', async () => {
    const handle = handleTarget();
    await requestRemoval(db, quiet(), handle);
    await confirmRemoval(db, quiet(), removalHash(handle), await adminId());
    const logs = captureLogs();
    expect(await rejectRemoval(db, logs.logger, removalHash(handle), await adminId())).toBeUndefined();
    expect(await rejectRemoval(db, logs.logger, randomHash(), await adminId())).toBeUndefined();
    expect(await removalRow(removalHash(handle))).toMatchObject([{ status: 'confirmed' }]);
    expect(logs.lines()).toMatchObject([{ level: 40, msg: 'Removal to decide not found' }, { level: 40, msg: 'Removal to decide not found' }]);
  });
});

describe('pendingRemovals', () => {
  it('lists requests waiting for review, oldest first, with how many workspaces saved each link', async () => {
    const [older, newer, handle, decided] = [linkTarget(), linkTarget(), handleTarget(), linkTarget()];
    await savedEverywhere(older.normalized);
    for (const target of [older, newer, handle, decided]) await requestRemoval(db, quiet(), target);
    await db.update(removals).set({ createdAt: new Date('1990-01-01T00:00:00Z') }).where(eq(removals.hash, urlHash(older.normalized)));
    await db.update(removals).set({ createdAt: new Date('1990-01-02T00:00:00Z') }).where(eq(removals.hash, urlHash(newer.normalized)));
    await db.update(removals).set({ createdAt: new Date('1990-01-03T00:00:00Z') }).where(eq(removals.hash, removalHash(handle)));
    await db.update(removals).set({ createdAt: new Date('1990-01-01T00:00:00Z') }).where(eq(removals.hash, urlHash(decided.normalized)));
    await confirmRemoval(db, quiet(), urlHash(decided.normalized), await adminId());
    const listed = (await pendingRemovals(db)).filter(row => [older, newer, handle, decided].some(target => target.normalized === row.target));
    expect(listed).toEqual([
      { hash: urlHash(older.normalized), kind: 'url', target: older.normalized, requestedAt: new Date('1990-01-01T00:00:00Z'), savedBy: 1 },
      { hash: urlHash(newer.normalized), kind: 'url', target: newer.normalized, requestedAt: new Date('1990-01-02T00:00:00Z'), savedBy: 0 },
      { hash: removalHash(handle), kind: 'handle', target: handle.normalized, requestedAt: new Date('1990-01-03T00:00:00Z'), savedBy: 0 }
    ]);
  });
});
