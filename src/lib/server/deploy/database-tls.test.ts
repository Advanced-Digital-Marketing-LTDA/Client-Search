import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, createServer } from 'node:tls';
import { describe, expect, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { certificateIn, tlsScript } from './database-tls.js';

const { logger } = captureLogs('provision');
const HBA = 'local all all trust\nhost all all 127.0.0.1/32 trust\nhost all all all scram-sha-256\n';

/** Runs the script as the Postgres image does, on a data folder with this pg_hba.conf, and returns the folder. */
function runScript(script: string, hba = HBA): string {
  const folder = mkdtempSync(join(tmpdir(), 'cs-pgdata-'));
  writeFileSync(join(folder, 'pg_hba.conf'), hba);
  writeFileSync(join(folder, 'postgresql.conf'), 'port = 5432\n');
  execFileSync('sh', ['-c', script], { env: { ...process.env, PGDATA: folder }, stdio: 'pipe' });
  return folder;
}

/** Connects over TLS to a server with the folder's certificate, as the app does: trusting only `ca`, for the name `host`. */
async function handshake(folder: string, ca: string, host: string): Promise<string> {
  const server = createServer({ cert: readFileSync(join(folder, 'server.crt')), key: readFileSync(join(folder, 'server.key')) }, socket => socket.on('error', () => socket.destroy()).end());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    return await new Promise(resolve => {
      const socket = connect({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, ca, servername: host }, () => {
        socket.destroy();
        resolve('trusted');
      });
      socket.on('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? err.message));
    });
  } finally {
    server.close();
  }
}

describe('tlsScript', () => {
  it('gives the server a certificate that the app trusts for this host alone', async () => {
    const script = await tlsScript('db1', logger);
    const folder = runScript(script);
    expect(await handshake(folder, certificateIn(script), 'db1')).toBe('trusted');
    expect(await handshake(folder, certificateIn(script), 'db2')).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
    expect(await handshake(folder, certificateIn(await tlsScript('db1', logger)), 'db1')).not.toBe('trusted');
  });

  it('keeps the key readable to Postgres alone, which refuses to start otherwise', async () => {
    const folder = runScript(await tlsScript('db1', logger));
    // Compared with a file made for its owner alone, since Windows reports other numbers.
    writeFileSync(join(folder, 'private'), '', { mode: 0o600 });
    expect(statSync(join(folder, 'server.key')).mode).toBe(statSync(join(folder, 'private')).mode);
  });

  it('makes a certificate that lasts ten years', async () => {
    const { validTo } = new X509Certificate(certificateIn(await tlsScript('db1', logger)));
    const days = (Date.parse(validTo) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(3_649);
    expect(days).toBeLessThanOrEqual(3_650);
  });

  it('turns TLS on and refuses connections over the network without it', async () => {
    const folder = runScript(await tlsScript('db1', logger));
    expect(readFileSync(join(folder, 'postgresql.conf'), 'utf8')).toBe('port = 5432\nssl = on\n');
    expect(readFileSync(join(folder, 'pg_hba.conf'), 'utf8')).toBe('local all all trust\nhost all all 127.0.0.1/32 trust\nhostssl all all all scram-sha-256\n');
  });

  it('stops the database from starting when the network rule it must change is not there', async () => {
    const script = await tlsScript('db1', logger);
    expect(() => runScript(script, 'host all all 0.0.0.0/0 trust\n')).toThrow();
  });
});

describe('tlsScript inside the Postgres image', () => {
  it('leaves the shell that sources it as it was, since that shell goes on to start Postgres', async () => {
    const folder = runScript(await tlsScript('db1', logger));
    writeFileSync(join(folder, 'pg_hba.conf'), HBA);
    writeFileSync(join(folder, 'tls.sh'), await tlsScript('db1', logger));
    const shell = 'umask 022; before=$-; . "$PGDATA/tls.sh"; [ "$before" = "$-" ] && umask';
    expect(execFileSync('sh', ['-c', shell], { env: { ...process.env, PGDATA: folder }, encoding: 'utf8' }).trim()).toBe('0022');
  });

  it('logs which host a certificate could not be made for, and fails', async () => {
    const logs = captureLogs('provision');
    await expect(tlsScript('no,such:host', logs.logger)).rejects.toThrow();
    expect(logs.lines().at(-1)).toMatchObject({ level: 50, host: 'no,such:host', msg: 'Certificate could not be made' });
  });
});

describe('certificateIn', () => {
  it('fails on a script without a certificate', () => {
    expect(() => certificateIn('echo "ssl = on"')).toThrow('No certificate found');
  });

  it('fails on a certificate that is cut off', async () => {
    const whole = certificateIn(await tlsScript('db1', logger));
    expect(() => certificateIn(whole.slice(0, -10))).toThrow('No certificate found');
    expect(() => certificateIn(whole.slice(10))).toThrow('No certificate found');
  });
});
