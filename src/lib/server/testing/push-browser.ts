import { createDecipheriv, createECDH, createHmac, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import type { PushMessage } from '#lib/push-message.js';
import type { PushSubscription } from '../alerts/devices.js';
import type { Received } from './search-stand-in.js';

const hmac = (key: Buffer, ...data: (Buffer | string)[]) => data.reduce((sum, part) => sum.update(part), createHmac('sha256', key)).digest();

/** A browser signed up for notifications at a push service, with keys of its own. */
export function newPushBrowser(origin: string) {
  const keys = createECDH('prime256v1');
  keys.generateKeys();
  const secret = randomBytes(16);
  const path = `/push/${randomUUID()}`;
  const subscription: PushSubscription = { endpoint: `${origin}${path}`, keys: { p256dh: keys.getPublicKey('base64url'), auth: secret.toString('base64url') } };
  /** Reads a notification as the browser would (RFC 8188 and 8291). Throws when it was not encrypted for this browser. */
  const read = ({ bytes }: Received): PushMessage => {
    const [salt, idLength] = [bytes.subarray(0, 16), bytes[20]!];
    const sender = bytes.subarray(21, 21 + idLength);
    const sealed = bytes.subarray(21 + idLength);
    const shared = hmac(hmac(secret, keys.computeSecret(sender)), 'WebPush: info\0', keys.getPublicKey(), sender, '\x01');
    const derived = hmac(salt, shared);
    const opened = createDecipheriv('aes-128-gcm', hmac(derived, 'Content-Encoding: aes128gcm\0\x01').subarray(0, 16), hmac(derived, 'Content-Encoding: nonce\0\x01').subarray(0, 12), { authTagLength: 16 });
    opened.setAuthTag(sealed.subarray(-16));
    const text = Buffer.concat([opened.update(sealed.subarray(0, -16)), opened.final()]);
    // The text ends with a 2 and then only padding.
    return JSON.parse(text.subarray(0, text.lastIndexOf(2)).toString('utf8')) as PushMessage;
  };
  return { path, subscription, read };
}

/** Who a push service sees a notification comes from: what its signed token claims and the key that signed it (RFC 8292). Throws when the signature is not that key's. */
export function senderOf({ headers }: Received): { claims: { aud: string; exp: number; sub: string }; publicKey: string } {
  const [, token, publicKey] = /^vapid t=([^,]+), ?k=(.+)$/.exec(headers.authorization ?? '')!;
  const [header, claims, signature] = token!.split('.');
  const point = Buffer.from(publicKey!, 'base64url');
  const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  if (!verify('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))) throw new Error('The signature is not of this key');
  return { claims: JSON.parse(Buffer.from(claims!, 'base64url').toString('utf8')), publicKey: publicKey! };
}
