import type { Currency } from '../../search/budgets.js';
import { eq } from 'drizzle-orm';
import type { AlertSettings } from '../alerts/dispatch.js';
import { pushKeys, type PushSettings } from '../alerts/push.js';
import { createUser } from '../auth/users.js';
import type { Queryable } from '../db/client.js';
import { finds, findScores, memberships, workspaceFinds } from '../db/schema.js';
import { createMailer } from '../mail/mailer.js';
import type { FindStatus } from '../finds.js';
import { ORIGIN, uniqueEmail } from './auth.js';
import { newFind } from './finds.js';
import { captureLogs } from './log-capture.js';

/** The app's key for push services in tests. */
export const TEST_PUSH_PRIVATE_KEY = Buffer.alloc(32, 7);
export const TEST_PUSH: PushSettings = { ...pushKeys(TEST_PUSH_PRIVATE_KEY), contact: 'mailto:alerts@clientsearch.example' };

/** Alert settings for tests of jobs that send none: nothing answers at its mail server or in Telegram's place, so a message fails. */
export const NO_EMAILS: AlertSettings = { mailer: createMailer('smtp://127.0.0.1:1', 'ClientSearch <alerts@clientsearch.example>', captureLogs().logger), origin: ORIGIN, push: TEST_PUSH, telegram: { endpoint: 'http://127.0.0.1:1', keys: { mode: 'hosted', appKeys: {}, sealKey: Buffer.alloc(32, 6) } } };

/** A new user with a confirmed address and the workspace they own. */
export interface Owned {
  workspaceId: string;
  userId: string;
  email: string;
}
export async function newOwner(db: Queryable): Promise<Owned> {
  const email = uniqueEmail('alerts');
  const user = await createUser(db, captureLogs().logger, { email, passwordHash: null, verified: true }, new Date());
  const [membership] = await db.select({ workspaceId: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id));
  return { workspaceId: membership!.workspaceId, userId: user.id, email };
}

export interface FoundFields {
  score?: number;
  status?: FindStatus;
  title?: string | null;
  savedAt?: Date | null;
  /** What it pays for one of a unit of its search, in dollars unless another currency is given. */
  pays?: [amount: number, unit: string, currency?: Currency];
  /** A find that is stored already. */
  id?: string;
}
/** Gives a workspace a scored find, as a run of its search would. */
export async function found(db: Queryable, search: { id: string; workspaceId: string }, at: Date, { score = 90, status = 'new', title = 'Need a pool', savedAt = null, pays, id }: FoundFields = {}): Promise<string> {
  if (id === undefined) {
    ({ id } = await newFind(db));
    await db.update(finds).set({ title, publishedAt: at }).where(eq(finds.id, id));
  }
  await db.insert(workspaceFinds).values({ workspaceId: search.workspaceId, findId: id, searchId: search.id, createdAt: at, status, statusBeforeHidden: status === 'hidden' ? 'new' : null, savedAt });
  await db.insert(findScores).values({ workspaceId: search.workspaceId, findId: id, type: 'request', intent: score, summary: 'Wants a pool built.', budgetAmount: pays?.[0], budgetUnit: pays?.[1], budgetCurrency: pays && (pays[2] ?? 'USD'), scoredAt: at });
  return id;
}
