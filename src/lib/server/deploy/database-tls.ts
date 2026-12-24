import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const CERTIFICATE = /-----BEGIN CERTIFICATE-----\n[^-]+-----END CERTIFICATE-----\n/;
const PRIVATE_KEY = /-----BEGIN PRIVATE KEY-----\n[^-]+-----END PRIVATE KEY-----\n/;
/** Ten years. Only this app trusts the certificate, and only for this one database. */
const DAYS = '3650';

/** The one match of a pattern in a text, or an error saying what the text lacks. */
function partOf(text: string, pattern: RegExp, what: string): string {
  const found = pattern.exec(text)?.[0];
  if (found === undefined) throw new Error(`No ${what} found`);
  return found;
}

/**
 * The script that turns on TLS when Postgres first creates its data folder: it saves a new certificate for `host` and
 * its key there, and refuses every connection over the network without TLS. The Postgres image runs it once, from
 * /docker-entrypoint-initdb.d, and never again on a folder that holds data.
 */
export async function tlsScript(host: string): Promise<string> {
  const { stdout } = await run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', '-', '-days', DAYS, '-subj', '/CN=clientsearch-db', '-addext', `subjectAltName=DNS:${host}`]);
  return `#!/bin/sh
set -eu
umask 077
cat > "$PGDATA/server.crt" <<'PEM'
${partOf(stdout, CERTIFICATE, 'certificate')}PEM
cat > "$PGDATA/server.key" <<'PEM'
${partOf(stdout, PRIVATE_KEY, 'private key')}PEM
echo "ssl = on" >> "$PGDATA/postgresql.conf"
sed -i 's/^host all all all /hostssl all all all /' "$PGDATA/pg_hba.conf"
grep -q '^hostssl all all all ' "$PGDATA/pg_hba.conf"
`;
}

/** The certificate in a script that `tlsScript` made, which the app checks the database against. */
export function certificateIn(script: string): string {
  return partOf(script, CERTIFICATE, 'certificate');
}
