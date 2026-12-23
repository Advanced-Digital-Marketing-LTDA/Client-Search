import * as fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { createSession, type Session } from '../auth/sessions.js';
import { pushDevices, sessions } from '../db/schema.js';
import { newOwner } from '../testing/alerts.js';
import { appConnection } from '../testing/database.js';
import { captureLogs } from '../testing/log-capture.js';
import { newPushBrowser } from '../testing/push-browser.js';
import { deviceName, devicesOf, onPushService, PUSH_SERVICES, pushSubscription, removeDevice, saveDevice } from './devices.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

const quiet = () => captureLogs().logger;
const FCM = 'https://fcm.googleapis.com';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const NOW = new Date('2026-12-22T12:00:00.000Z');
const signIn = async (userId: string) => (await createSession(db, quiet(), userId, 'signed_in', NOW)).session;

describe('onPushService', () => {
  it('takes the addresses browsers get from the services of Google, Mozilla, Microsoft and Apple', () => {
    for (const endpoint of [`${FCM}/fcm/send/abc:def`, `${FCM}/wp/abc`, 'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://wns2-par02p.notify.windows.com/w/?token=abc', 'https://web.push.apple.com/QAbc']) expect(onPushService(endpoint, PUSH_SERVICES), endpoint).toBe(true);
  });

  it('refuses any other address, and one dressed up as theirs', () => {
    const others = ['http://fcm.googleapis.com/wp/a', 'https://fcm.googleapis.com:8443/wp/a', 'https://fcm.googleapis.com.evil.example/wp/a', 'https://evil.example/fcm.googleapis.com', 'https://user@fcm.googleapis.com/wp/a', 'https://:pass@fcm.googleapis.com/wp/a', 'https://evilpush.apple.com/a', 'https://push.apple.com/a', 'http://web.push.apple.com/a', 'https://web.push.apple.com:444/a', 'https://web.push.apple.com.evil.example/a', 'https://10.0.0.1/a', 'http://localhost/a', 'not an address'];
    for (const endpoint of others) expect(onPushService(endpoint, PUSH_SERVICES), endpoint).toBe(false);
  });

  it('never takes an address whose host is not one of theirs', async () => {
    await fc.assert(
      fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), endpoint => {
        const { hostname } = new URL(endpoint);
        const theirs = hostname === 'fcm.googleapis.com' || ['.push.services.mozilla.com', '.notify.windows.com', '.push.apple.com'].some(end => hostname.endsWith(end));
        expect(onPushService(endpoint, PUSH_SERVICES)).toBe(theirs && endpoint.startsWith('https:') && new URL(endpoint).port === '');
      })
    );
  });
});

describe('pushSubscription', () => {
  const { subscription } = newPushBrowser(FCM);

  it('reads what a browser gives, and refuses keys of another length or alphabet and an address that is too long', () => {
    expect(pushSubscription.parse({ ...subscription, expirationTime: null })).toEqual(subscription);
    const withKeys = (keys: Partial<typeof subscription.keys>) => pushSubscription.safeParse({ ...subscription, keys: { ...subscription.keys, ...keys } }).success;
    for (const length of [15, 17]) expect(withKeys({ auth: Buffer.alloc(length).toString('base64url') })).toBe(false);
    for (const length of [64, 66]) expect(withKeys({ p256dh: Buffer.alloc(length).toString('base64url') })).toBe(false);
    // As long as a key, but no point of the curve.
    expect(withKeys({ p256dh: Buffer.alloc(65, 4).toString('base64url') })).toBe(false);
    expect(withKeys({ auth: `${subscription.keys.auth}==` })).toBe(false);
    expect(withKeys({ auth: `+${subscription.keys.auth.slice(1)}` })).toBe(false);
    const long = (length: number) => pushSubscription.safeParse({ ...subscription, endpoint: `${FCM}/`.padEnd(length, 'a') }).success;
    expect([long(2_000), long(2_001)]).toEqual([true, false]);
  });
});

describe('deviceName', () => {
  it('names a browser and its system as its user would', () => {
    const webkit = 'AppleWebKit/537.36 (KHTML, like Gecko)';
    const names: Record<string, string> = {
      [CHROME]: 'Chrome on Windows',
      [`${CHROME} Edg/143.0.0.0`]: 'Edge on Windows',
      [`${CHROME} OPR/120.0.0.0`]: 'Opera on Windows',
      [`Mozilla/5.0 (Linux; Android 16; SM-S938B) ${webkit} SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36`]: 'Samsung Internet on Android',
      [`Mozilla/5.0 (Linux; Android 10; K) ${webkit} Chrome/143.0.0.0 Mobile Safari/537.36`]: 'Chrome on Android',
      'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0': 'Firefox on Linux',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15': 'Safari on Mac',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1': 'Safari on iPhone',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0 Mobile/15E148 Safari/604.1': 'Chrome on iPhone',
      'Mozilla/5.0 (iPad; CPU OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/146.0 Mobile/15E148 Safari/605.1.15': 'Firefox on iPad',
      [`Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) ${webkit} Chrome/143.0.0.0 Safari/537.36`]: 'Chrome on ChromeOS',
      'curl/8.0': 'Browser'
    };
    for (const [agent, name] of Object.entries(names)) expect(deviceName(agent), agent).toBe(name);
    expect(deviceName(null)).toBe('Browser');
  });
});

describe('devices', () => {
  const on = async (session: Session, browser = newPushBrowser(FCM), at = NOW, logs = captureLogs()) => {
    await saveDevice(db, logs.logger, session, CHROME, browser.subscription, at);
    return browser;
  };
  const list = async (session: Session) => devicesOf(db, quiet(), session);

  it('lists a user’s own devices, the oldest first, and marks the one asking', async () => {
    const [{ userId }, other] = [await newOwner(db), await newOwner(db)];
    const [phone, laptop] = [await signIn(userId), await signIn(userId)];
    const logs = captureLogs();
    const second = await on(laptop, undefined, new Date(NOW.getTime() + 1));
    const first = await on(phone, undefined, NOW, logs);
    await on(await signIn(other.userId));
    const [failedAt, endedAt] = [new Date(NOW.getTime() + 2), new Date(NOW.getTime() + 3)];
    await db.update(pushDevices).set({ failedAt, endedAt }).where(eq(pushDevices.endpoint, second.subscription.endpoint));
    // The address of another device never leaves the server: whoever has it could take its notifications for theirs.
    expect(await list(phone)).toEqual([
      { id: expect.any(String), name: 'Chrome on Windows', endpoint: first.subscription.endpoint, createdAt: NOW, failedAt: null, endedAt: null, here: true },
      { id: expect.any(String), name: 'Chrome on Windows', endpoint: null, createdAt: new Date(NOW.getTime() + 1), failedAt, endedAt, here: false }
    ]);
    expect((await list(laptop)).map(each => each.here)).toEqual([false, true]);
    expect(logs.lines()).toEqual([expect.objectContaining({ level: 30, msg: 'Notifications turned on for a device', userId, name: 'Chrome on Windows', service: 'fcm.googleapis.com' })]);
    for (const secret of [first.path, ...Object.values(first.subscription.keys)]) expect(logs.raw()).not.toContain(secret);
  });

  it('keeps one address for each sign-in, and moves a browser to the account that turned it on last', async () => {
    const [one, two] = [await newOwner(db), await newOwner(db)];
    const session = await signIn(one.userId);
    await on(session);
    const again = await on(session);
    expect((await list(session)).map(each => each.endpoint)).toEqual([again.subscription.endpoint]);
    const taker = await signIn(two.userId);
    await on(taker, again);
    expect(await list(session)).toEqual([]);
    expect(await list(taker)).toHaveLength(1);
  });

  it('turns off only the user’s own device, and forgets one whose sign-in ends', async () => {
    const [one, two] = [await newOwner(db), await newOwner(db)];
    const [mine, theirs] = [await signIn(one.userId), await signIn(two.userId)];
    await on(mine);
    await on(theirs);
    const [device] = await list(mine);
    const logs = captureLogs();
    expect(await removeDevice(db, logs.logger, two.userId, device!.id)).toBe(false);
    expect(await list(mine)).toHaveLength(1);
    expect(await removeDevice(db, logs.logger, one.userId, device!.id)).toBe(true);
    expect(await list(mine)).toEqual([]);
    expect(logs.lines().map(line => line.found)).toEqual([false, true]);
    await db.delete(sessions).where(eq(sessions.id, theirs.id));
    expect(await db.select().from(pushDevices).where(eq(pushDevices.sessionId, theirs.id))).toEqual([]);
  });
});
