import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { connectionConfig, describeTarget } from './config.js';

const caFile = join(mkdtempSync(join(tmpdir(), 'cs-ca-')), 'ca.crt');
writeFileSync(caFile, '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n');

describe('connectionConfig', () => {
  it('turns verify-full into a TLS connection that checks the server against the CA file', () => {
    expect(connectionConfig(`postgres://app:secret@clientsearch-db:6543/clientsearch?sslmode=verify-full&sslrootcert=${caFile}`)).toEqual({
      host: 'clientsearch-db',
      port: 6543,
      user: 'app',
      password: 'secret',
      database: 'clientsearch',
      ssl: { ca: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n', rejectUnauthorized: true }
    });
  });

  it('turns sslmode=disable into a plain connection on the default port, and unwraps an IPv6 host', () => {
    expect(connectionConfig('postgres://app:secret@[2001:db8::1]:5433/clientsearch?sslmode=disable')).toMatchObject({ host: '2001:db8::1', port: 5433 });
    expect(connectionConfig('postgres://app:secret@[::1]/clientsearch?sslmode=disable')).toEqual({ host: '::1', port: 5432, user: 'app', password: 'secret', database: 'clientsearch', ssl: false });
  });

  it('fails loudly when the CA file is missing', () => {
    expect(() => connectionConfig('postgres://app:secret@db/cs?sslmode=verify-full&sslrootcert=/no/such/ca.crt')).toThrow(/ENOENT/);
  });

  it('refuses a URL that did not pass validation instead of guessing a TLS mode', () => {
    expect(() => connectionConfig('postgres://app:secret@db/cs')).toThrow(/^Database URL for db has sslmode=\(none\); only a validated URL may be used$/);
    expect(() => connectionConfig(`postgres://app:secret@db/cs?sslmode=require&sslrootcert=${caFile}`)).toThrow(/^Database URL for db has sslmode=require; only a validated URL may be used$/);
    expect(() => connectionConfig('postgres://app:secret@db/cs?sslmode=verify-full')).toThrow(/^Database URL for db has sslmode=verify-full; only a validated URL may be used$/);
  });

  it('decodes any role, password and database the URL encodes', async () => {
    // A URL path cannot hold a database named . or .., even escaped: the parser drops dot segments.
    const database = fc.string({ minLength: 1, unit: 'grapheme' }).filter(name => name !== '.' && name !== '..');
    await fc.assert(
      fc.property(fc.string({ minLength: 1, unit: 'grapheme' }), fc.string({ minLength: 1, unit: 'grapheme' }), database, (user, password, database) => {
        const url = new URL('postgres://placeholder@127.0.0.1/x?sslmode=disable');
        url.username = encodeURIComponent(user);
        url.password = encodeURIComponent(password);
        url.pathname = `/${encodeURIComponent(database)}`;
        expect(connectionConfig(url.href)).toMatchObject({ user, password, database });
      })
    );
  });
});

describe('describeTarget', () => {
  it('names the host, database and role, and never the password', () => {
    const target = describeTarget('postgres://clientsearch_app:hunter2hunter2@clientsearch-db:5432/clientsearch?sslmode=disable');
    expect(target).toEqual({ host: 'clientsearch-db:5432', database: 'clientsearch', role: 'clientsearch_app' });
    expect(JSON.stringify(target)).not.toContain('hunter2');
  });
});
