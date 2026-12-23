import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { creditEntries, memberships, usageDays, workspaces } from '#lib/server/db/schema.js';
import { isoDay } from '#lib/server/search/window.js';
import { newOwner, type Owned } from '#lib/server/testing/alerts.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

const open = async (user?: Owned) => {
  const token = user && (await tokenFor(app.connection, { id: user.userId }));
  return outcomeOf(async () => load((await webEvent(app.connection, '/settings/usage', { token })) as never));
};

describe('the usage page', () => {
  it('shows what the workspace used this month and the credits it has left, which the lifetime plan has none of', async () => {
    const { db } = app.connection;
    const user = await newOwner(db);
    const { workspaceId } = user;
    await db.insert(creditEntries).values({ workspaceId, amount: 40, reason: `test grant ${randomUUID()}` });
    await db.insert(usageDays).values({ workspaceId, day: isoDay(new Date()), provider: 'exa', calls: 2, postsFetched: 0, credits: 6 });
    const used = { usage: { engines: [{ id: 'exa', searches: 2, credits: 6 }], credits: { total: 6 } } };
    expect(await open(user)).toMatchObject({ data: { ...used, credits: { left: 40, wait: 'none' } } });
    await db.update(workspaces).set({ lifetimeAt: new Date() }).where(eq(workspaces.id, workspaceId));
    expect(await open(user)).toMatchObject({ data: { ...used, credits: null } });
  });

  it('is for the workspace’s owner, signed in', async () => {
    const { db } = app.connection;
    const [owner, member] = [await newOwner(db), await newOwner(db)];
    await db.update(memberships).set({ workspaceId: owner.workspaceId, role: 'member' }).where(eq(memberships.userId, member.userId));
    expect(await open(member)).toEqual({ error: { status: 403, message: 'Only the workspace’s owner can see and change its usage.' } });
    await expect(open()).rejects.toThrow('A guarded route ran without a session');
  });
});
