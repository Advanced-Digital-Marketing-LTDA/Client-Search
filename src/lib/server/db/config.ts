import { readFileSync } from 'node:fs';
import type pg from 'pg';

/**
 * Driver settings from a database URL that passed env validation. Each part is set explicitly, so nothing in the URL's
 * query can change the host, role or TLS the validation approved: verify-full with the given CA, or no TLS only when
 * the URL says sslmode=disable.
 */
export function connectionConfig(value: string): pg.ClientConfig {
  const url = new URL(value);
  const mode = url.searchParams.get('sslmode');
  const ca = url.searchParams.get('sslrootcert');
  let ssl: pg.ClientConfig['ssl'];
  if (mode === 'verify-full' && ca) ssl = { ca: readFileSync(ca, 'utf8'), rejectUnauthorized: true };
  else if (mode === 'disable') ssl = false;
  else throw new Error(`Database URL for ${url.hostname} has sslmode=${mode ?? '(none)'}; only a validated URL may be used`);
  return {
    host: url.hostname.replace(/[[\]]/g, ''),
    port: url.port === '' ? 5432 : Number(url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    ssl
  };
}

/** Where a URL points, for logs: never the password. */
export function describeTarget(value: string): { host: string; database: string; role: string } {
  const url = new URL(value);
  return { host: url.host, database: decodeURIComponent(url.pathname.slice(1)), role: decodeURIComponent(url.username) };
}
