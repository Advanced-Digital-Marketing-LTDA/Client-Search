import { DrizzleQueryError } from 'drizzle-orm/errors';
import pg from 'pg';

/** Keys whose values are credentials or session secrets, matched case-insensitively at any depth. */
const SECRET_KEY = /(password|passwd|secret|token|apikey|api_key|api-key|authorization|cookie|privatekey|private_key|credentials?)$/i;
/** Parts of HTTP client errors that carry request headers and bodies. */
const TRANSPORT_KEYS = new Set(['config', 'request', 'response']);
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g;
/** The password in a URL's user info, such as postgres://role:password@host, up to the last @ before the host. */
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s/]*@/gi;
const MAX_DEPTH = 8;

export const REDACTED = '[redacted]';

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

/** Returns a copy safe to log: secret-named keys and auth header values are replaced, cycles and depth are bounded. */
export function scrub(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') return value.replace(BEARER, `$1 ${REDACTED}`).replace(URL_PASSWORD, `$1${REDACTED}@`);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[truncated]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => scrub(item, depth + 1, seen));
  const source = value instanceof Error ? errorFields(value) : (value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(source)) {
    if (isSecretKey(key)) out[key] = REDACTED;
    else if (value instanceof Error && TRANSPORT_KEYS.has(key)) out[key] = REDACTED;
    else out[key] = scrub(inner, depth + 1, seen);
  }
  return out;
}

function errorFields(error: Error): Record<string, unknown> {
  // A Postgres error repeats row values (addresses, emails, hashes) in its message, detail and stack; keep what names the rule.
  if (error instanceof pg.DatabaseError) {
    const { code, severity, constraint, table, column } = error;
    return { type: error.constructor.name, code, severity, constraint, table, column };
  }
  const fields: Record<string, unknown> = { type: error.constructor.name, message: error.message, stack: error.stack };
  for (const [key, inner] of Object.entries(error)) fields[key] = inner;
  // Node throws one when every address of a host fails; its errors are not enumerable.
  if (error instanceof AggregateError) fields.errors = error.errors;
  // A failed query repeats its parameters (addresses, emails, hashes) in its message and stack; keep only the query.
  if (error instanceof DrizzleQueryError) {
    const message = `Failed query: ${error.query}`;
    Object.assign(fields, { message, stack: error.stack?.replace(error.message, message), params: REDACTED });
  }
  if (error.cause !== undefined) fields.cause = error.cause;
  return fields;
}
