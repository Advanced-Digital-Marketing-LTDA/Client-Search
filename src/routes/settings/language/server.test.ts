import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser, type User } from '#lib/server/auth/users.js';
import { memberships, workspaces } from '#lib/server/db/schema.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

const PATH = '/settings/language';
const SIGNED_OUT = 'A guarded route ran without a session; the auth hook did not run';
const newUser = () => createUser(app.connection.db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
async function workspaceOf(user: User) {
  const [workspace] = await app.connection.db.select({ id: workspaces.id, language: workspaces.searchLanguage }).from(memberships).innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId)).where(eq(memberships.userId, user.id));
  if (!workspace) throw new Error('The user has no workspace');
  return workspace;
}
const page = (user: User) => outcomeOf(async () => load((await webEvent(app.connection, PATH, { token: await tokenFor(app.connection, user) })) as never));
/** Sends the form as the user, and returns its outcome and the lines it logged. */
async function save(user: User | undefined, form: Record<string, string>) {
  const event = await webEvent(app.connection, `${PATH}?/save`, { method: 'POST', token: user && (await tokenFor(app.connection, user)), form });
  const logs = captureLogs();
  Object.assign(event.locals, { log: logs.logger });
  return { outcome: await outcomeOf(() => (actions.save as (sent: never) => unknown)(event as never)), logs };
}
const languages = [{ id: 'en', label: 'English' }, { id: 'es', label: 'Spanish' }, { id: 'pt', label: 'Portuguese' }];

describe('the search language page', () => {
  it('starts on English, and shows the language that was saved, for that workspace alone', async () => {
    const [user, other] = [await newUser(), await newUser()];
    expect(await page(user)).toEqual({ data: { owner: true, language: 'en', languages } });
    for (const language of ['pt', 'es', 'en', 'pt'] as const) {
      const { outcome, logs } = await save(user, { language });
      expect(outcome).toEqual({ data: { saved: true } });
      expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 20, msg: 'Search language saved', workspaceId: (await workspaceOf(user)).id, language }));
      expect(await page(user)).toEqual({ data: { owner: true, language, languages } });
    }
    expect(await workspaceOf(other)).toMatchObject({ language: 'en' });
  });

  it.each(['', 'fr', 'PT', 'pt-br'])('refuses “%s”, and keeps the language as it was', async language => {
    const user = await newUser();
    await save(user, { language: 'es' });
    const { outcome, logs } = await save(user, { language });
    expect(outcome).toEqual({ failure: { status: 400, data: { errors: { language: 'Pick a language from the list.' }, values: { language } } } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Search language not saved: it is not one of the list', workspaceId: (await workspaceOf(user)).id }));
    expect(await workspaceOf(user)).toMatchObject({ language: 'es' });
  });

  it('shows nothing to a member of another’s workspace, and lets them change nothing', async () => {
    const [owner, member] = [await newUser(), await newUser()];
    await app.connection.db.update(memberships).set({ workspaceId: (await workspaceOf(owner)).id, role: 'member' }).where(eq(memberships.userId, member.id));
    expect(await page(member)).toEqual({ data: { owner: false, language: null, languages } });
    const { outcome, logs } = await save(member, { language: 'pt' });
    expect(outcome).toEqual({ failure: { status: 403, data: { errors: { form: 'Only the workspace’s owner can change its search language.' }, values: {} } } });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Search language change refused: the user owns no workspace', userId: member.id }));
    expect(await workspaceOf(owner)).toMatchObject({ language: 'en' });
  });

  it('never runs for a visitor who is signed out', async () => {
    const event = await webEvent(app.connection, PATH);
    await expect((async () => load(event as never))()).rejects.toThrow(SIGNED_OUT);
    await expect(save(undefined, { language: 'pt' })).rejects.toThrow(SIGNED_OUT);
  });
});
