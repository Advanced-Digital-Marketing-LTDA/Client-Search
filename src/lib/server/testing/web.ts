import { randomBytes, randomUUID } from 'node:crypto';
import { isActionFailure, isHttpError, isRedirect, type Cookies, type RequestEvent } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { inject } from 'vitest';
import { PUSH_SERVICES } from '../alerts/devices.js';
import { configureApp, type Outside } from '../app.js';
import { SEARCH_ENDPOINTS } from '../search/adapter.js';
import { createSession, readSession, type SessionStage } from '../auth/sessions.js';
import { connectWebDatabase } from '../db/web.js';
import { TEST_PUSH_PRIVATE_KEY } from './alerts.js';
import { TEST_COMPANY } from './company.js';
import { loadWebEnv } from '../env.js';
import { captureLogs, type CapturedLogs } from './log-capture.js';
import { startMailCatcher, type MailCatcher } from './mail-catcher.js';
import { localsFor } from './request-event.js';
import { ORIGIN, uniqueEmail } from './auth.js';
import { TEST_STRIPE_KEY, TEST_WEBHOOK_SECRET } from './stripe.js';
import { createUser, type User } from '../auth/users.js';
import { single } from '../db/rows.js';
import { creditEntries, memberships } from '../db/schema.js';
import type { Connection } from '../db/client.js';

export const ADMIN_EMAIL = 'admin@clientsearch.example';
/** The key the test web app seals provider keys with. */
export const TEST_PROVIDER_KEY_ENCRYPTION_KEY = Buffer.alloc(32, 6);
/** The test web app's own Perplexity key, as the hosted service's would be. */
export const TEST_APP_PERPLEXITY_KEY = 'pplx-test-app-key';

/** An address nothing answers at. */
const NOWHERE = 'http://127.0.0.1:1';

export interface WebApp {
  connection: Connection;
  catcher: MailCatcher;
  logs: CapturedLogs;
  close: () => Promise<void>;
}

/** Connects the web database and configures the app services exactly as server init does, with mail going to a local catcher. */
const REFUSED_DOMAIN = 'refused.clientsearch.example';

/** A unique address the web app's mail server refuses, to test what a visitor sees when an email can't be sent. */
export function refusedEmail(label: string): string {
  return `${label}-${randomUUID()}@${REFUSED_DOMAIN}`;
}

/** Starts the app as the hosted service would run, with any settings in `overrides` changed. Claude and the search providers are called at local stand-ins, or nowhere. */
export async function startWebApp(overrides: Record<string, string | undefined> = {}, outside: Partial<Outside> = {}): Promise<WebApp> {
  const logs = captureLogs();
  const catcher = await startMailCatcher({ refuse: address => address.endsWith(`@${REFUSED_DOMAIN}`) });
  const env = loadWebEnv({
    ORIGIN,
    SOURCE_COMMIT: 'local',
    DATABASE_URL: inject('databaseUrl'),
    SMTP_URL: catcher.url,
    EMAIL_FROM: 'ClientSearch <alerts@clientsearch.example>',
    TOTP_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
    ADMIN_EMAILS: ADMIN_EMAIL,
    ADDRESS_HEADER: 'X-Forwarded-For',
    PUSH_PRIVATE_KEY: TEST_PUSH_PRIVATE_KEY.toString('base64'),
    DEPLOYMENT_MODE: 'hosted',
    PROVIDER_KEY_ENCRYPTION_KEY: TEST_PROVIDER_KEY_ENCRYPTION_KEY.toString('base64'),
    PERPLEXITY_API_KEY: TEST_APP_PERPLEXITY_KEY,
    ...(overrides.DEPLOYMENT_MODE !== 'self-hosted' && { STRIPE_SECRET_KEY: TEST_STRIPE_KEY, STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET }),
    ...overrides
  });
  const connection = await connectWebDatabase(env.DATABASE_URL, logs.logger);
  configureApp(env, logs.logger, TEST_COMPANY, { claude: NOWHERE, search: { ...SEARCH_ENDPOINTS, ...Object.fromEntries(Object.keys(SEARCH_ENDPOINTS).map(name => [name, NOWHERE])) }, pushServices: PUSH_SERVICES, telegram: NOWHERE, stripe: NOWHERE, previewTimeoutMs: 10_000, ...outside });
  return {
    connection,
    catcher,
    logs,
    close: async () => {
      await catcher.close();
      await connection.pool.end();
    }
  };
}

type CookieOptions = Parameters<Cookies['set']>[2];

interface SetCookie {
  value: string;
  options: CookieOptions;
}

/** Cookies kept in memory, recording each set and delete with its options so tests can check them. */
export class CookieJar {
  readonly values = new Map<string, string>();
  readonly sets = new Map<string, SetCookie>();
  readonly deleted = new Map<string, CookieOptions>();

  get(name: string) {
    return this.values.get(name);
  }
  getAll() {
    return [...this.values].map(([name, value]) => ({ name, value }));
  }
  set(name: string, value: string, options: CookieOptions) {
    this.values.set(name, value);
    this.sets.set(name, { value, options });
  }
  delete(name: string, options: CookieOptions) {
    this.values.delete(name);
    this.deleted.set(name, options);
  }
  serialize(name: string, value: string) {
    return `${name}=${value}`;
  }
}

export interface EventOptions {
  method?: string;
  form?: Record<string, string> | [string, string][];
  json?: unknown;
  body?: string | ReadableStream<Uint8Array>;
  token?: string;
  routeId?: string;
  /** The caller's address; a fresh one by default, so rate limits on one test never reach another. */
  ip?: string;
}

/** A random address in the IPv6 documentation range. */
export function testAddress(): string {
  return `2001:db8::${randomBytes(6).toString('hex').match(/.{4}/g)!.join(':')}`;
}

export type TestEvent = RequestEvent & { cookies: CookieJar; sentHeaders: Record<string, string> };

/** A RequestEvent built from a real Request, with the session the auth hook would have read from the token. */
export async function webEvent(connection: Connection, path: string, { method = 'GET', form, json, body, token, routeId = path, ip = testAddress() }: EventOptions = {}): Promise<TestEvent> {
  const logs = captureLogs();
  const init: RequestInit = { method };
  if (form) init.body = new URLSearchParams(form);
  if (json !== undefined) init.body = JSON.stringify(json);
  if (body !== undefined) Object.assign(init, { body, duplex: 'half' });
  if (json !== undefined || body !== undefined) init.headers = { 'content-type': 'application/json' };
  const request = new Request(new URL(path, ORIGIN), init);
  const cookies = new CookieJar();
  const locals: App.Locals = localsFor(logs.logger);
  if (token !== undefined) {
    cookies.values.set('session', token);
    const valid = await readSession(connection.db, logs.logger, token, new Date());
    if (valid) Object.assign(locals, { session: valid.session, user: valid.user });
  }
  const sentHeaders: Record<string, string> = {};
  return {
    request,
    url: new URL(request.url),
    route: { id: routeId },
    params: {},
    locals,
    cookies,
    sentHeaders,
    getClientAddress: () => ip,
    setHeaders: (headers: Record<string, string>) => Object.assign(sentHeaders, headers),
    platform: undefined,
    isDataRequest: false,
    isSubRequest: false,
    isRemoteRequest: false,
    fetch
  } as unknown as TestEvent;
}

/** A session token for a user at the given stage. */
export async function tokenFor(connection: Connection, user: Pick<User, 'id'>, stage: SessionStage = 'signed_in'): Promise<string> {
  return (await createSession(connection.db, captureLogs().logger, user.id, stage, new Date())).token;
}

export type Outcome = { redirect: { status: number; location: string } } | { failure: { status: number; data: unknown } } | { error: { status: number; message: string } } | { data: unknown };

/** Runs a load, action or endpoint and turns SvelteKit's thrown redirects and errors into values. */
export async function outcomeOf(run: () => unknown): Promise<Outcome> {
  try {
    const data = await run();
    if (isActionFailure(data)) return { failure: { status: data.status, data: data.data } };
    return { data };
  } catch (thrown) {
    if (isRedirect(thrown)) return { redirect: { status: thrown.status, location: thrown.location } };
    if (isHttpError(thrown)) return { error: { status: thrown.status, message: thrown.body.message } };
    throw thrown;
  }
}

/** A user who owns a workspace of their own, with as many credits. */
export async function newOwner({ connection: { db } }: WebApp, credits = 0): Promise<{ user: User; workspaceId: string }> {
  const user = await createUser(db, captureLogs().logger, { email: uniqueEmail(), passwordHash: null, verified: true }, new Date());
  const { workspaceId } = single(await db.select({ workspaceId: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)));
  if (credits > 0) await db.insert(creditEntries).values({ workspaceId, amount: credits, reason: 'test grant' });
  return { user, workspaceId };
}

/** What a page's load, action or endpoint answers the user, or someone signed out. */
export async function askAs({ connection }: WebApp, handler: unknown, user: User | undefined, { path, form, params = {} }: { path: string; form?: Record<string, string>; params?: Record<string, string> }): Promise<Outcome> {
  const event = await webEvent(connection, path, { method: form ? 'POST' : 'GET', token: user && (await tokenFor(connection, user)), form });
  Object.assign(event, { params });
  return outcomeOf(() => (handler as (event: never) => unknown)(event as never));
}
