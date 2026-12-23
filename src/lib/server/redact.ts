import { DrizzleQueryError } from 'drizzle-orm/errors';
import pg from 'pg';

/** Keys whose values are credentials or session secrets, matched case-insensitively at any depth. */
const SECRET_KEY = /(password|passwd|secret|token|(api|secret|private|access|encryption)[-_]?key|authorization|cookie|credentials?)$/i;
/** Parts of HTTP client errors that carry request headers and bodies. */
const TRANSPORT_KEYS = new Set(['config', 'request', 'response']);
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g;
/** The password in a URL's user info, such as postgres://role:password@host, up to the last @ before the host. */
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s/]*@/gi;
/** A value given to a name inside a string, such as password=... in a connection string or token=... in an address. */
const ASSIGNMENT = /(?<![\w-])([\w-]+)(\s*=\s*)("[^"]*"|'[^']*'|["']?[^\s&"']+)/g;
const MAX_DEPTH = 8;

export const REDACTED = '[redacted]';

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

function scrubText(text: string): string {
  return text
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(URL_PASSWORD, `$1${REDACTED}@`)
    .replace(ASSIGNMENT, (whole, name: string, equals: string) => (isSecretKey(name) ? `${name}${equals}${REDACTED}` : whole));
}

/** Returns a copy safe to log: secret-named keys, auth header values and secrets named inside strings are replaced, cycles and depth are bounded. */
export function scrub(value: unknown, parents: readonly object[] = []): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (parents.includes(value)) return '[circular]';
  if (parents.length >= MAX_DEPTH) return '[truncated]';
  const path = [...parents, value];
  if (Array.isArray(value)) return value.map(item => scrub(item, path));
  const source = value instanceof Error ? errorFields(value) : (value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(source)) {
    if (isSecretKey(key)) out[key] = REDACTED;
    else if (value instanceof Error && TRANSPORT_KEYS.has(key)) out[key] = REDACTED;
    else out[key] = scrub(inner, path);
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
