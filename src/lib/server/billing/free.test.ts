import type { RequestEvent } from '@sveltejs/kit';
import { and, eq, sql } from 'drizzle-orm';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { SessionStage } from '../auth/sessions.js';
import { createUser, type User } from '../auth/users.js';
import type { Database } from '../db/client.js';
import { single } from '../db/rows.js';
import { jobs, memberships, workspaces } from '../db/schema.js';
import { providerKeyStatus } from '../providers/keys.js';
import { uniqueEmail } from '../testing/auth.js';
import { billingBench, errorsIn, quiet } from '../testing/billing.js';
import { appConnection } from '../testing/database.js';
import { sessionsWaitingForLock } from '../testing/locks.js';
import { captureLogs, type CapturedLogs } from '../testing/log-capture.js';
import { localsFor } from '../testing/request-event.js';
import { ownedWorkspaceOf, type OwnedWorkspace } from '../workspaces.js';
import { END_BILLING_JOB } from './end.js';
import { createFreeHandle } from './free.js';
import { endLifetime, placesFor } from './lifetime.js';

const bench = billingBench();
const { db, work, opened, settle } = bench;

const newUser = ({ verified = true } = {}) => createUser(db, quiet(), { email: uniqueEmail(), passwordHash: null, verified }, new Date());
const workspaceOf = async (user: User) => (await ownedWorkspaceOf(db, quiet(), user.id)) as OwnedWorkspace;

/** The jobs that end a checkout or subscription in Stripe. */
const endsOf = (id: string) => db.select({ payload: jobs.payload }).from(jobs).where(and(eq(jobs.kind, END_BILLING_JOB), sql`${jobs.payload}::text like ${`%${id}%`}`));

/** Opens a page as a user, with `free` the emails of the free accounts, and returns what was logged and whether the page was reached. */
async function visit({ user, free, stage = 'signed_in', on = db, logs = captureLogs() }: { user: User | null; free: readonly string[]; stage?: SessionStage; on?: Database; logs?: CapturedLogs }) {
  const locals = Object.assign(localsFor(logs.logger), user && { user, session: { stage } });
  let reached = false;
  await createFreeHandle(() => on, () => free)({ event: { locals } as unknown as RequestEvent, resolve: async () => ((reached = true), new Response('page')) });
  return { logs, reached };
}

describe('a free account', () => {
  it('runs on its own keys with no credits and no payment from its first page on, and takes none of the places for sale', async () => {
    const [user, other] = [await newUser(), await newUser()];
    const { id } = await workspaceOf(user);
    const free = ['someone@clientsearch.example', user.email];
    const { logs, reached } = await visit({ user, free });
    expect(reached).toBe(true);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 30, msg: 'Free account: its workspace runs on its own keys, without credits', workspaceId: id }));
    expect(logs.raw()).not.toContain(user.email);
    expect((await workspaceOf(user)).lifetime).toBe(true);
    const status = await providerKeyStatus(db, quiet(), { mode: 'hosted', appKeys: { perplexity: { apiKey: 'app' } }, sealKey: Buffer.alloc(32) }, id);
    expect(status.find(({ provider }) => provider === 'perplexity')).toMatchObject({ source: 'workspace', on: false });
    expect((await placesFor(db, id)).holdsPlace).toBe(false);
    await visit({ user: other, free });
    expect((await workspaceOf(other)).lifetime).toBe(false);
  });

  it('is only who is listed, confirmed and signed in to the end, whatever pages open and how often', async () => {
    const visitor = fc.record({ verified: fc.boolean(), listed: fc.boolean(), stage: fc.constantFrom<SessionStage>('signed_in', 'second_factor'), visits: fc.integer({ min: 1, max: 3 }), others: fc.array(fc.emailAddress(), { maxLength: 3 }) });
    await fc.assert(
      fc.asyncProperty(visitor, async ({ verified, listed, stage, visits, others }) => {
        const user = await newUser({ verified });
        const free = listed ? [...others, user.email] : others;
        for (let time = 0; time < visits; time += 1) expect((await visit({ user, free, stage })).reached).toBe(true);
        expect((await workspaceOf(user)).lifetime).toBe(verified && listed && stage === 'signed_in');
      }),
      { numRuns: 25 }
    );
  });

  it('whose workspace cannot be read fails its page, and the logs say whose', async () => {
    const user = await newUser();
    const [extra] = await db.insert(workspaces).values({ name: 'Second' }).returning({ id: workspaces.id });
    await db.insert(memberships).values({ userId: user.id, workspaceId: extra!.id, role: 'owner' });
    const logs = captureLogs();
    await expect(visit({ user, free: [user.email], logs })).rejects.toThrow();
    expect(errorsIn(logs)).toContainEqual(expect.objectContaining({ userId: user.id, msg: 'Free account not set up' }));
  });

  it('is given once, also when pages open at once, and again when a refund took it back', async () => {
    const user = await newUser();
    const { id } = await workspaceOf(user);
    const free = [user.email];
    const since = async () => single(await db.select({ at: workspaces.lifetimeAt }).from(workspaces).where(eq(workspaces.id, id))).at;
    const name = `free-${user.id}`;
    const [own, observer] = [appConnection(name), appConnection()];
    let opening!: Promise<Awaited<ReturnType<typeof visit>>[]>;
    try {
      // Both pages see a workspace without the plan, then wait to give it.
      await db.transaction(async tx => {
        await tx.select().from(workspaces).where(eq(workspaces.id, id)).for('update');
        opening = Promise.all([visit({ user, free, on: own.db }), visit({ user, free, on: own.db })]);
        await expect.poll(() => sessionsWaitingForLock(observer.db, name, workspaces), { timeout: 5_000 }).toBe(2);
      });
      await opening;
    } finally {
      await Promise.all([own.pool.end(), observer.pool.end()]);
    }
    const pages = await opening;
    expect(pages.map(({ reached }) => reached)).toEqual([true, true]);
    expect(pages.flatMap(({ logs }) => logs.lines()).filter(({ msg }) => String(msg).startsWith('Free account: its workspace runs'))).toHaveLength(1);
    const first = await since();
    expect(first).toBeInstanceOf(Date);
    const { logs } = await visit({ user, free });
    expect(await since()).toEqual(first);
    expect(logs.lines().filter(({ level }) => Number(level) >= 30)).toEqual([]);
    await db.transaction(tx => endLifetime(tx, quiet(), id, new Date()));
    await visit({ user, free });
    expect(await since()).not.toBeNull();
  });

  it('ends the monthly plan it paid for, so nothing is charged any more', async () => {
    const user = await newUser();
    const { id } = await workspaceOf(user);
    const { paid } = await bench.bought('monthly', id);
    await visit({ user, free: [user.email] });
    for (const { payload } of await endsOf(paid.subscription!)) await work(END_BILLING_JOB, payload);
    expect(bench.stripe.subscriptions.get(paid.subscription!)!.status).toBe('canceled');
  });

  it('closes a checkout for the lifetime plan it had open, and frees the place that held', async () => {
    const user = await newUser();
    const { id } = await workspaceOf(user);
    const { checkout, sessionId } = await opened('lifetime', id);
    expect((await placesFor(db, id)).holdsPlace).toBe(true);
    await visit({ user, free: [user.email] });
    const ends = await endsOf(sessionId);
    expect(ends).toHaveLength(1);
    await work(END_BILLING_JOB, ends[0]!.payload);
    expect(await settle(checkout)).toEqual({ open: false, outcome: 'expired' });
    expect((await placesFor(db, id)).holdsPlace).toBe(false);
    expect((await workspaceOf(user)).lifetime).toBe(true);
  });

  it('that paid for the lifetime plan as it became free is named as an error, for a person to refund', async () => {
    const user = await newUser();
    const { id } = await workspaceOf(user);
    const { sessionId } = await opened('lifetime', id);
    await visit({ user, free: [user.email] });
    bench.stripe.pay(sessionId);
    const logs = captureLogs();
    for (const { payload } of await endsOf(sessionId)) await work(END_BILLING_JOB, payload, new Date(), logs);
    expect(errorsIn(logs)).toMatchObject([{ sessionId, msg: 'A checkout was paid before it could be closed: refund it in Stripe' }]);
  });

  it('that owns no workspace gets none, and the logs say so', async () => {
    const user = await newUser();
    await db.update(memberships).set({ role: 'member' }).where(eq(memberships.userId, user.id));
    const { logs, reached } = await visit({ user, free: [user.email] });
    expect(reached).toBe(true);
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, userId: user.id, msg: 'Free account not set up: its user owns no workspace' }));
  });

  it('keeps the plan once its email is off the list', async () => {
    const user = await newUser();
    await visit({ user, free: [user.email] });
    await visit({ user, free: [] });
    expect((await workspaceOf(user)).lifetime).toBe(true);
  });

  it('is only for a confirmed email, signed in to the end, and its own workspace', async () => {
    const [unconfirmed, halfway, member, owner] = [await newUser({ verified: false }), await newUser(), await newUser(), await newUser()];
    await visit({ user: unconfirmed, free: [unconfirmed.email] });
    await visit({ user: halfway, free: [halfway.email], stage: 'second_factor' });
    const { id: joined } = await workspaceOf(owner);
    await db.update(memberships).set({ workspaceId: joined, role: 'member' }).where(eq(memberships.userId, member.id));
    expect((await visit({ user: member, free: [member.email] })).reached).toBe(true);
    for (const user of [unconfirmed, halfway, owner]) expect((await workspaceOf(user)).lifetime).toBe(false);
    expect((await visit({ user: null, free: [owner.email] })).reached).toBe(true);
  });
});
