import { DrizzleQueryError } from 'drizzle-orm/errors';
import pg from 'pg';

/** Keys whose values are credentials or session secrets, matched case-insensitively at any depth. */
const SECRET_KEY = /(password|passwd|secret|token|(api|secret|private|access|encryption)[-_]?key|authorization|cookie|credentials?)$/i;
/** Parts of HTTP client errors that carry request headers and bodies. */
const TRANSPORT_KEYS = new Set(['config', 'request', 'response']);
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g;
/** The password in a URL's user info, such as postgres://role:password@host, up to the last @ before the host. */
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s/]*@/gi;
/** A name given a value inside a string, such as password= in a connection string, token= in an address or "token": in JSON. */
const NAMED = /(?<![\w-])([\w-]+)(?:\s*=|\\?"\s*:)\s*/g;
/** The forms the value that follows can take: in quotes, up to the closing one or the end of a text cut off inside them, or up to a space or the & between query parameters. */
const VALUES = [/\\"[^]*?(?:\\"|$)/y, /"(?:[^"\\]|\\[^])*(?:"|\\?$)/y, /'(?:[^'\\]|\\[^])*(?:'|\\?$)/y, /[^\s&]+/y];
const MAX_DEPTH = 8;
/** Objects written for one log line. Objects that link to each other are written once per path, which grows without this limit. */
const MAX_OBJECTS = 10_000;

export const REDACTED = '[redacted]';

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

/** Where the value that starts at a position ends: the position itself when there is none. */
function valueEnd(text: string, from: number): number {
  for (const form of VALUES) {
    form.lastIndex = from;
    if (form.test(text)) return form.lastIndex;
  }
  return from;
}

/** Replaces the values that follow secret names inside a string. */
function maskNamed(text: string): string {
  let masked = '';
  let done = 0;
  for (const match of text.matchAll(NAMED)) {
    if (match.index < done || !isSecretKey(match[1] ?? '')) continue;
    const from = match.index + match[0].length;
    const to = valueEnd(text, from);
    if (to === from) continue;
    masked += text.slice(done, from) + REDACTED;
    done = to;
  }
  return masked + text.slice(done);
}

function scrubText(text: string): string {
  return maskNamed(text.replace(BEARER, `$1 ${REDACTED}`).replace(URL_PASSWORD, `$1${REDACTED}@`));
}

function isHidden(owner: object, key: string): boolean {
  return isSecretKey(key) || (owner instanceof Error && TRANSPORT_KEYS.has(key));
}

function scrubObject(value: object, parents: readonly object[], count: { objects: number }): unknown {
  if (parents.includes(value)) return '[circular]';
  if (parents.length >= MAX_DEPTH || count.objects >= MAX_OBJECTS) return '[truncated]';
  count.objects += 1;
  const path = [...parents, value];
  if (Array.isArray(value)) return value.map(item => scrubValue(item, path, count));
  const source = value instanceof Error ? errorFields(value) : (value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(source)) out[key] = isHidden(value, key) ? REDACTED : scrubValue(inner, path, count);
  return out;
}

function scrubValue(value: unknown, parents: readonly object[], count: { objects: number }): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  return scrubObject(value, parents, count);
}

/** Returns a copy safe to log: secret-named keys, auth header values and secrets named inside strings are replaced, and cycles, depth and size are bounded. */
export function scrub(value: unknown): unknown {
  return scrubValue(value, [], { objects: 0 });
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
