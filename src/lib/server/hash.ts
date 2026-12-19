import { createHash } from 'node:crypto';

/** The SHA-256 hex digest of a string, the form every hashed column in the database holds. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
