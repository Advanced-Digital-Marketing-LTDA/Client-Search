import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { createUser } from './auth/users.js';
import { memberships, workspaces } from './db/schema.js';
import { uniqueEmail } from './testing/auth.js';
import { appConnection } from './testing/database.js';
import { newWorkspace } from './testing/finds.js';
import { captureLogs } from './testing/log-capture.js';
import { ownedWorkspaceOf } from './workspaces.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const newUser = () => createUser(db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
const ownedBy = async (userId: string) => (await db.select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, userId)))[0]!.id;

describe('ownedWorkspaceOf', () => {
  it('gives the workspace a user owns, with whether it had its free preview and bought the lifetime plan', async () => {
    const user = await newUser();
    const id = await ownedBy(user.id);
    const logs = captureLogs();
    expect(await ownedWorkspaceOf(db, logs.logger, user.id)).toEqual({ id, name: 'My workspace', lifetime: false, previewed: false, stealth: false });
    expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Owned workspace read', userId: user.id, workspaceId: id }]);
    await db.update(workspaces).set({ previewedAt: new Date() }).where(eq(workspaces.id, id));
    expect(await ownedWorkspaceOf(db, logs.logger, user.id)).toEqual({ id, name: 'My workspace', lifetime: false, previewed: true, stealth: false });
    await db.update(workspaces).set({ previewedAt: null, lifetimeAt: new Date() }).where(eq(workspaces.id, id));
    expect(await ownedWorkspaceOf(db, logs.logger, user.id)).toEqual({ id, name: 'My workspace', lifetime: true, previewed: false, stealth: false });
  });

  it('gives null for a user who only belongs to another’s workspace', async () => {
    const [owner, member] = [await newUser(), await newUser()];
    await db.delete(workspaces).where(eq(workspaces.id, await ownedBy(member.id)));
    await db.insert(memberships).values({ workspaceId: await ownedBy(owner.id), userId: member.id, role: 'member' });
    const logs = captureLogs();
    expect(await ownedWorkspaceOf(db, logs.logger, member.id)).toBeNull();
    expect(logs.lines()).toMatchObject([{ level: 20, msg: 'Owned workspace read', userId: member.id, workspaceId: null }]);
  });

  it('fails loudly rather than pick one of several owned workspaces', async () => {
    const user = await newUser();
    const second = await newWorkspace(db);
    await db.insert(memberships).values({ workspaceId: second.id, userId: user.id, role: 'owner' });
    const logs = captureLogs();
    await expect(ownedWorkspaceOf(db, logs.logger, user.id)).rejects.toThrow(`User ${user.id} owns 2 workspaces; a page that changes one must name it`);
    expect(logs.lines()).toMatchObject([{ level: 50, msg: 'User owns more than one workspace', userId: user.id, owned: 2 }]);
  });
});
