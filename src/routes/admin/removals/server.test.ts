import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser, findUserByEmail } from '#lib/server/auth/users.js';
import { finds, removals } from '#lib/server/db/schema.js';
import { requestRemoval } from '#lib/server/finds/removals.js';
import { urlHash } from '#lib/server/finds/url.js';
import { uniqueEmail } from '#lib/server/testing/auth.js';
import { newFind } from '#lib/server/testing/finds.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { ADMIN_EMAIL, outcomeOf, startWebApp, tokenFor, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions, load } from './+page.server.js';

let app: WebApp;
let adminToken: string;
let memberToken: string;
let adminId: string;
let memberId: string;
beforeAll(async () => {
  app = await startWebApp();
  const quiet = captureLogs().logger;
  const admin = (await findUserByEmail(app.connection.db, ADMIN_EMAIL)) ?? (await createUser(app.connection.db, quiet, { email: ADMIN_EMAIL, passwordHash: null, verified: true }, new Date()));
  adminId = admin.id;
  adminToken = await tokenFor(app.connection, admin);
  const member = await createUser(app.connection.db, quiet, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  memberId = member.id;
  memberToken = await tokenFor(app.connection, member);
});
afterAll(() => app.close());

type Run = (event: never) => unknown;
const event = (token: string | undefined, form?: Record<string, string>) => webEvent(app.connection, '/admin/removals', { token, ...(form ? { method: 'POST', form } : {}) });
const run = async (action: Run | undefined, built: ReturnType<typeof event>) => outcomeOf(async () => action!((await built) as never));

async function pendingLink() {
  const normalized = `https://reddit.com/r/pools/comments/${crypto.randomUUID()}`;
  const find = await newFind(app.connection.db, { urlHash: urlHash(normalized) });
  await requestRemoval(app.connection.db, captureLogs().logger, { kind: 'url', normalized });
  return { normalized, hash: urlHash(normalized), find };
}
const statusOf = async (hash: string) => (await app.connection.db.select({ status: removals.status }).from(removals).where(eq(removals.hash, hash)))[0]?.status;
const findExists = async (id: string) => (await app.connection.db.select({ id: finds.id }).from(finds).where(eq(finds.id, id))).length === 1;

describe('the removal review', () => {
  it('lists the requests waiting for an admin', async () => {
    const link = await pendingLink();
    const outcome = (await run(load as Run, event(adminToken))) as { data: { pending: { hash: string }[] } };
    expect(outcome.data.pending).toContainEqual({ hash: link.hash, kind: 'url', target: link.normalized, requestedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/) as string, savedBy: 0 });
  });

  it('confirms a request, deleting the find, and rejects another, keeping it', async () => {
    const [confirmed, rejected] = [await pendingLink(), await pendingLink()];
    expect(await run(actions.confirm as Run, event(adminToken, { hash: confirmed.hash }))).toEqual({ data: { confirmed: { kind: 'url', findsDeleted: 1 } } });
    expect(await statusOf(confirmed.hash)).toBe('confirmed');
    expect(await findExists(confirmed.find.id)).toBe(false);
    expect(await run(actions.reject as Run, event(adminToken, { hash: rejected.hash }))).toEqual({ data: { rejected: { kind: 'url' } } });
    expect(await statusOf(rejected.hash)).toBeUndefined();
    expect(await findExists(rejected.find.id)).toBe(true);
  });

  it('says a request was already decided, and refuses a value that is no request', async () => {
    const link = await pendingLink();
    await run(actions.confirm as Run, event(adminToken, { hash: link.hash }));
    for (const action of [actions.confirm, actions.reject]) {
      expect(await run(action as Run, event(adminToken, { hash: link.hash }))).toEqual({ failure: { status: 409, data: { errors: { form: 'This request was already decided.' }, values: {} } } });
      expect(await run(action as Run, event(adminToken, { hash: 'not-a-hash' }))).toMatchObject({ failure: { status: 400, data: { errors: { hash: 'Choose a request from the list.' } } } });
    }
  });

  it('answers 404 to a signed-in user who is not an admin, and decides nothing', async () => {
    const link = await pendingLink();
    expect(await run(load as Run, event(memberToken))).toEqual({ error: { status: 404, message: 'Not Found' } });
    for (const action of [actions.confirm, actions.reject]) expect(await run(action as Run, event(memberToken, { hash: link.hash }))).toEqual({ error: { status: 404, message: 'Not Found' } });
    expect(await statusOf(link.hash)).toBe('pending');
  });

  it('refuses to run for a signed-out visitor, and decides nothing', async () => {
    const link = await pendingLink();
    await expect(run(load as Run, event(undefined))).rejects.toThrow('A guarded route ran without a session; the auth hook did not run');
    for (const action of [actions.confirm, actions.reject]) await expect(run(action as Run, event(undefined, { hash: link.hash }))).rejects.toThrow('A guarded route ran without a session; the auth hook did not run');
    expect(await statusOf(link.hash)).toBe('pending');
  });

  it('logs each decision with the admin, and a refused member', async () => {
    const link = await pendingLink();
    const logs = captureLogs();
    const built = await event(adminToken, { hash: link.hash });
    Object.assign(built.locals, { log: logs.logger });
    await outcomeOf(() => actions.confirm!(built as never));
    expect(logs.lines()).toMatchObject([{ level: 30, msg: 'Removal confirmed', decidedBy: adminId }]);
    const refused = await event(memberToken);
    Object.assign(refused.locals, { log: logs.logger });
    await outcomeOf(() => load(refused as never));
    expect(logs.lines().at(-1)).toMatchObject({ level: 40, msg: 'Admin page refused to a user who is not an admin', userId: memberId });
  });
});
