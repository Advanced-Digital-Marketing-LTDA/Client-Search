import { ECDH } from 'node:crypto';
import { and, asc, eq, inArray, or } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Session } from '../auth/sessions.js';
import type { Queryable } from '../db/client.js';
import { pushDevices, sessions } from '../db/schema.js';

/**
 * Where the push services of today's browsers take notifications: Google for Chrome, Edge on Android and most others,
 * Mozilla for Firefox, Microsoft for Edge on Windows and Apple for Safari. The worker posts to no other address, since
 * a browser, and so anyone signed in, says where its notifications go.
 */
export const PUSH_SERVICES = ['https://fcm.googleapis.com', 'https://*.push.services.mozilla.com', 'https://*.notify.windows.com', 'https://*.push.apple.com'] as const;

const WILDCARD = 'https://*.';

/** Whether an address is on one of these push services: on its origin, or on a subdomain of one written with a star. */
export function onPushService(endpoint: string, services: readonly string[]): boolean {
  const url = URL.parse(endpoint);
  if (url?.username !== '' || url.password !== '') return false;
  // On https and its usual port, the origin is the host with nothing after it.
  const isHttps = url.origin === `https://${url.hostname}`;
  return services.some(service => (service.startsWith(WILDCARD) ? isHttps && url.hostname.endsWith(service.slice(WILDCARD.length - 1)) : url.origin === service));
}

const bytes = (length: number) => z.string().refine(value => /^[A-Za-z0-9_-]+$/.test(value) && Buffer.from(value, 'base64url').length === length, { abort: true });
/** Whether a key is a point of the curve web push encrypts with: nothing could be sent to a browser with any other. */
function onCurve(key: string): boolean {
  try {
    ECDH.convertKey(key, 'prime256v1', 'base64url');
    return true;
  } catch {
    // The one thing it throws for here is such a key, which the form then refuses.
    return false;
  }
}
/** A browser's push subscription, as `PushSubscription.toJSON` gives it. */
export const pushSubscription = z.object({ endpoint: z.url().max(2_000), keys: z.object({ p256dh: bytes(65).refine(onCurve), auth: bytes(16) }) });
export type PushSubscription = z.infer<typeof pushSubscription>;

const BROWSERS = [['Edg', 'Edge'], ['OPR/', 'Opera'], ['SamsungBrowser', 'Samsung Internet'], ['Firefox', 'Firefox'], ['FxiOS', 'Firefox'], ['CriOS', 'Chrome'], ['Chrome', 'Chrome'], ['Safari', 'Safari']] as const;
const SYSTEMS = [['Android', 'Android'], ['iPhone', 'iPhone'], ['iPad', 'iPad'], ['Windows', 'Windows'], ['Mac OS X', 'Mac'], ['CrOS', 'ChromeOS'], ['Linux', 'Linux']] as const;

/** What a list of devices calls a browser, from how it names itself: Chrome on Android. */
export function deviceName(userAgent: string | null): string {
  const named = (list: readonly (readonly [string, string])[]) => list.find(([part]) => userAgent?.includes(part))?.[1];
  const browser = named(BROWSERS) ?? 'Browser';
  const system = named(SYSTEMS);
  return system === undefined ? browser : `${browser} on ${system}`;
}

/** Turns on notifications for the browser a session is signed in on, in place of any it had. */
export async function saveDevice(db: Queryable, logger: Logger, session: Pick<Session, 'id' | 'userId'>, userAgent: string | null, { endpoint, keys }: PushSubscription, now: Date): Promise<void> {
  const name = deviceName(userAgent);
  await db.transaction(async tx => {
    // A browser keeps one address, so one that another account left on moves to this sign-in.
    await tx.delete(pushDevices).where(or(eq(pushDevices.sessionId, session.id), eq(pushDevices.endpoint, endpoint)));
    await tx.insert(pushDevices).values({ sessionId: session.id, name, endpoint, ...keys, createdAt: now });
  });
  logger.info({ userId: session.userId, name, service: new URL(endpoint).host }, 'Notifications turned on for a device');
}

/** The user's devices that were set to show notifications, the oldest first, and whether each is the one `session` is on. Only that one's address is given, since an address is as good as a key to its browser. */
export async function devicesOf(db: Queryable, logger: Logger, session: Pick<Session, 'id' | 'userId'>) {
  const rows = await db
    .select({ id: pushDevices.id, sessionId: pushDevices.sessionId, name: pushDevices.name, endpoint: pushDevices.endpoint, createdAt: pushDevices.createdAt, failedAt: pushDevices.failedAt, endedAt: pushDevices.endedAt })
    .from(pushDevices)
    .innerJoin(sessions, eq(sessions.id, pushDevices.sessionId))
    .where(eq(sessions.userId, session.userId))
    .orderBy(asc(pushDevices.createdAt), asc(pushDevices.id));
  logger.debug({ userId: session.userId, devices: rows.length }, 'Devices read');
  return rows.map(({ sessionId, endpoint, ...device }) => {
    const here = sessionId === session.id;
    return { ...device, endpoint: here ? endpoint : null, here };
  });
}

/** Turns off notifications for one of the user's devices. Returns false when they have no such device. */
export async function removeDevice(db: Queryable, logger: Logger, userId: string, deviceId: string): Promise<boolean> {
  const mine = db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId));
  const removed = await db
    .delete(pushDevices)
    .where(and(eq(pushDevices.id, deviceId), inArray(pushDevices.sessionId, mine)))
    .returning({ id: pushDevices.id });
  logger.info({ userId, deviceId, found: removed.length > 0 }, 'Notifications turned off for a device');
  return removed.length > 0;
}
