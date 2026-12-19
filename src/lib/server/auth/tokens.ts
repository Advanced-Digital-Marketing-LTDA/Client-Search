import { randomBytes } from 'node:crypto';
import { sha256Hex } from '../hash.js';

/** A random 256-bit token for a cookie or an emailed link, in base64url so it fits in either without escaping. */
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

/** The SHA-256 hex digest the database stores in place of a token, so a leaked table gives no usable token. */
export function hashToken(token: string): string {
  return sha256Hex(token);
}
