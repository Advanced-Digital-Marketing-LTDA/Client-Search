import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser, type User } from '#lib/server/auth/users.js';
import { businessProfiles, memberships } from '#lib/server/db/schema.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

type Run = (event: never) => unknown;
const SIGNED_OUT = 'A guarded route ran without a session; the auth hook did not run';
const typed = { industry: 'Custom pools', services: 'Gunite pools', rates: '$150 an hour', area: 'Austin', portfolio: 'https://pools.example/work\nhttps://pools.example/spas' };
const newUser = () => createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
const ownedBy = async (user: User) => (await app.connection.db.select({ id: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)))[0]!.id;
const profileOf = async (workspaceId: string) => (await app.connection.db.select().from(businessProfiles).where(eq(businessProfiles.workspaceId, workspaceId)))[0];
const page = async (user: User) => outcomeOf(async () => (load as Run)((await webEvent(app.connection, '/settings/business', { token: await tokenFor(app.connection, user) })) as never));
/** Sends a form as the user, and returns its outcome and the lines it logged. */
async function send(action: 'save' | 'delete', user: User | undefined, form: Record<string, string> = {}) {
  const event = await webEvent(app.connection, `/settings/business?/${action}`, { method: 'POST', token: user && (await tokenFor(app.connection, user)), form });
  const logs = captureLogs();
  Object.assign(event.locals, { log: logs.logger });
  return { outcome: await outcomeOf(() => (actions[action] as Run)(event as never)), logs };
}
/** A user who belongs to another's workspace and owns none. */
async function newMember(workspaceId: string) {
  const user = await newUser();
  await app.connection.db.update(memberships).set({ workspaceId, role: 'member' }).where(eq(memberships.userId, user.id));
  return user;
}

describe('the business profile page', () => {
  it('starts empty, shows what was saved, and saves over it', async () => {
    const user = await newUser();
    expect(await page(user)).toEqual({ data: { owner: true, business: null } });
    const { outcome, logs } = await send('save', user, typed);
    expect(outcome).toEqual({ data: { saved: true } });
    expect(await page(user)).toEqual({ data: { owner: true, business: typed } });
    const saved = await profileOf(await ownedBy(user));
    expect(saved).toMatchObject({ rates: '$150 an hour', portfolio: ['https://pools.example/work', 'https://pools.example/spas'] });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Business profile saved', workspaceId: saved!.workspaceId, links: 2 }));
    for (const said of Object.values(typed)) expect(logs.raw()).not.toContain(said.split('\n')[0]);

    await send('save', user, { ...typed, services: 'Spas', rates: '', area: ' ', portfolio: '' });
    expect(await page(user)).toEqual({ data: { owner: true, business: { industry: 'Custom pools', services: 'Spas', rates: '', area: '', portfolio: '' } } });
    const again = await profileOf(saved!.workspaceId);
    expect(again).toMatchObject({ rates: null, area: null });
    expect(again!.updatedAt.getTime()).toBeGreaterThan(saved!.updatedAt.getTime());
  });

  it('names each field that is not valid, keeps what was typed, and leaves the profile as it was', async () => {
    const user = await newUser();
    await send('save', user, typed);
    const bad = { ...typed, industry: ' ', portfolio: 'my site' };
    const { outcome, logs } = await send('save', user, bad);
    expect(outcome).toEqual({ failure: { status: 400, data: { errors: { industry: 'Name your industry.', portfolio: 'Write each link in full on its own line, such as https://example.com/work.' }, values: bad } } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Business profile not saved: some fields are not valid', workspaceId: await ownedBy(user), fields: ['industry', 'portfolio'] }));
    expect(await page(user)).toEqual({ data: { owner: true, business: typed } });
  });

  it('deletes the profile, and says when there is none', async () => {
    const [user, other] = [await newUser(), await newUser()];
    await send('save', user, typed);
    await send('save', other, typed);
    expect((await send('delete', user)).outcome).toEqual({ data: { deleted: true } });
    expect(await page(user)).toEqual({ data: { owner: true, business: null } });
    expect(await page(other)).toEqual({ data: { owner: true, business: typed } });
    const { outcome, logs } = await send('delete', user);
    expect(outcome).toEqual({ failure: { status: 404, data: { errors: { form: 'There is no business profile to delete.' }, values: {} } } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Business profile not deleted: there was none', workspaceId: await ownedBy(user) }));
  });

  it('shows nothing to a member of another’s workspace, and lets them change nothing', async () => {
    const owner = await newUser();
    await send('save', owner, typed);
    const workspaceId = await ownedBy(owner);
    const member = await newMember(workspaceId);
    expect(await page(member)).toEqual({ data: { owner: false, business: null } });
    for (const action of ['save', 'delete'] as const) {
      const { outcome, logs } = await send(action, member, { ...typed, industry: 'Taken over' });
      expect(outcome).toEqual({ failure: { status: 403, data: { errors: { form: 'Only the workspace’s owner can change its business profile.' }, values: {} } } });
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Business profile change refused: the user owns no workspace', userId: member.id }));
    }
    expect(await profileOf(workspaceId)).toMatchObject({ industry: 'Custom pools' });
  });

  it('never runs for a visitor who is signed out', async () => {
    const event = await webEvent(app.connection, '/settings/business');
    await expect((load as Run)(event as never)).rejects.toThrow(SIGNED_OUT);
    for (const action of ['save', 'delete'] as const) await expect(send(action, undefined, typed)).rejects.toThrow(SIGNED_OUT);
  });
});
