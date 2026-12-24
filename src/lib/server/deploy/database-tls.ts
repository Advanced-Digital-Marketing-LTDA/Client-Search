import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
/** Ten years. Only this app trusts the certificate, and only for this one database. */
const DAYS = '3650';

/** The first PEM block with this label in a text, with its two marker lines, or an error saying what the text lacks. */
function pemIn(text: string, label: 'CERTIFICATE' | 'PRIVATE KEY'): string {
  const end = `-----END ${label}-----\n`;
  const [from, to] = [text.indexOf(`-----BEGIN ${label}-----\n`), text.indexOf(end)];
  if (from === -1 || to < from) throw new Error(`No ${label.toLowerCase()} found`);
  return text.slice(from, to + end.length);
}

/**
 * The script that turns on TLS when Postgres first creates its data folder: it saves a new certificate for `host` and
 * its key there, and refuses every connection over the network without TLS. The Postgres image runs it once, from
 * /docker-entrypoint-initdb.d, and never again on a folder that holds data.
 */
export async function tlsScript(host: string): Promise<string> {
  const { stdout } = await run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', '-', '-days', DAYS, '-subj', '/CN=clientsearch-db', '-addext', `subjectAltName=DNS:${host}`]);
  // OpenSSL ends lines the way its system does, and the script runs in a Linux container.
  const made = stdout.replaceAll('\r\n', '\n');
  return `#!/bin/sh
set -eu
umask 077
cat > "$PGDATA/server.crt" <<'PEM'
${pemIn(made, 'CERTIFICATE')}PEM
cat > "$PGDATA/server.key" <<'PEM'
${pemIn(made, 'PRIVATE KEY')}PEM
echo "ssl = on" >> "$PGDATA/postgresql.conf"
sed -i 's/^host all all all /hostssl all all all /' "$PGDATA/pg_hba.conf"
grep -q '^hostssl all all all ' "$PGDATA/pg_hba.conf"
`;
}

/** The certificate in a script that `tlsScript` made, which the app checks the database against. */
export function certificateIn(script: string): string {
  return pemIn(script, 'CERTIFICATE');
}
