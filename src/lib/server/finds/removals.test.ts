import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { finds, removals, workspaceFinds } from '../db/schema.js';
import { sha256Hex } from '../hash.js';
import { appConnection } from '../testing/database.js';
import { newFind, newWorkspace } from '../testing/finds.js';
import { captureLogs } from '../testing/log-capture.js';
import { removalHash, removalTarget, removeFromClientSearch } from './removals.js';
import { normalizeUrl, urlHash } from './url.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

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

describe('removeFromClientSearch', () => {
  it('lists a link and deletes its find from every workspace, saved or not, once', async () => {
    const normalized = `https://reddit.com/r/pools/comments/${crypto.randomUUID()}`;
    const find = await newFind(db, { urlHash: urlHash(normalized) });
    const other = await newFind(db);
    const [first, second] = [await newWorkspace(db), await newWorkspace(db)];
    await db.insert(workspaceFinds).values([
      { workspaceId: first.id, findId: find.id, savedAt: new Date() },
      { workspaceId: second.id, findId: find.id },
      { workspaceId: second.id, findId: other.id, savedAt: new Date() }
    ]);
    const logs = captureLogs();
    expect(await removeFromClientSearch(db, logs.logger, { kind: 'url', normalized })).toEqual({ alreadyListed: false, findsDeleted: 1 });
    expect(await db.select().from(finds).where(eq(finds.id, find.id))).toEqual([]);
    expect(await db.select().from(workspaceFinds).where(eq(workspaceFinds.findId, find.id))).toEqual([]);
    expect(await db.select({ findId: workspaceFinds.findId }).from(workspaceFinds).where(eq(workspaceFinds.workspaceId, second.id))).toEqual([{ findId: other.id }]);
    expect(await db.select({ kind: removals.kind }).from(removals).where(eq(removals.hash, find.urlHash))).toEqual([{ kind: 'url' }]);
    expect(logs.lines()).toMatchObject([{ level: 30, msg: 'Removal request applied', kind: 'url', alreadyListed: false, findsDeleted: 1 }]);
    expect(logs.raw()).not.toContain('reddit.com');
    expect(logs.raw()).not.toContain(find.urlHash);

    expect(await removeFromClientSearch(db, captureLogs().logger, { kind: 'url', normalized })).toEqual({ alreadyListed: true, findsDeleted: 0 });
  });

  it('lists a link nobody has found yet, and a handle, deleting nothing', async () => {
    const link = { kind: 'url' as const, normalized: `https://x.com/a/status/${crypto.randomUUID()}` };
    expect(await removeFromClientSearch(db, captureLogs().logger, link)).toEqual({ alreadyListed: false, findsDeleted: 0 });
    const handle = { kind: 'handle' as const, normalized: `someone-${crypto.randomUUID()}` };
    expect(await removeFromClientSearch(db, captureLogs().logger, handle)).toEqual({ alreadyListed: false, findsDeleted: 0 });
    expect(await removeFromClientSearch(db, captureLogs().logger, handle)).toEqual({ alreadyListed: true, findsDeleted: 0 });
    expect(await db.select({ kind: removals.kind }).from(removals).where(eq(removals.hash, sha256Hex(handle.normalized)))).toEqual([{ kind: 'handle' }]);
  });

  it('never deletes a find for a handle, even one whose hash equals a stored find', async () => {
    const handle = `collide-${crypto.randomUUID()}`;
    const find = await newFind(db, { urlHash: sha256Hex(handle) });
    expect(await removeFromClientSearch(db, captureLogs().logger, { kind: 'handle', normalized: handle })).toEqual({ alreadyListed: false, findsDeleted: 0 });
    expect(await db.select({ id: finds.id }).from(finds).where(eq(finds.id, find.id))).toEqual([{ id: find.id }]);
  });

  it('lists a link once and deletes its find once when the same request arrives twice at the same time', async () => {
    const normalized = `https://reddit.com/r/pools/comments/${crypto.randomUUID()}`;
    await newFind(db, { urlHash: urlHash(normalized) });
    const results = await Promise.all([1, 2].map(() => removeFromClientSearch(db, captureLogs().logger, { kind: 'url', normalized })));
    expect(results.map(result => result.alreadyListed).sort()).toEqual([false, true]);
    expect(results.reduce((sum, result) => sum + result.findsDeleted, 0)).toBe(1);
    expect(await db.select({ kind: removals.kind }).from(removals).where(eq(removals.hash, urlHash(normalized)))).toEqual([{ kind: 'url' }]);
  });
});
