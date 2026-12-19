import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigError, loadMigrationEnv, loadSetupEnv, loadWebEnv, logLevelOf, parseEnv, sourceCommitOf } from './env.js';

const LOCAL_DB = 'postgres://app:secret@127.0.0.1:5432/clientsearch?sslmode=disable';
const db = { DATABASE_URL: LOCAL_DB };

describe('loadWebEnv', () => {
  it('reads a complete environment', () => {
    const sha = 'a'.repeat(40);
    expect(loadWebEnv({ ...db, ORIGIN: 'https://clientsearch.example', LOG_LEVEL: 'info', SOURCE_COMMIT: sha })).toEqual({
      ORIGIN: 'https://clientsearch.example',
      LOG_LEVEL: 'info',
      SOURCE_COMMIT: sha,
      DATABASE_URL: LOCAL_DB
    });
  });

  it('uses debug logging when LOG_LEVEL is unset', () => {
    expect(loadWebEnv({ ...db, ORIGIN: 'http://localhost:3000', SOURCE_COMMIT: 'local' })).toEqual({ ORIGIN: 'http://localhost:3000', LOG_LEVEL: 'debug', SOURCE_COMMIT: 'local', DATABASE_URL: LOCAL_DB });
  });

  it('refuses to start without a build marker', () => {
    expect(() => loadWebEnv({ ...db, ORIGIN: 'http://localhost:3000' })).toThrow(/^Invalid environment: SOURCE_COMMIT: /);
  });

  it('names every invalid setting in one error', () => {
    const error = (() => {
      try {
        loadWebEnv({ ...db, ORIGIN: 'not a url', LOG_LEVEL: 'loud', SOURCE_COMMIT: 'abc' });
      } catch (caught) {
        return caught;
      }
      throw new Error('expected loadCoreEnv to throw');
    })();
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).issues.map(issue => issue.split(':')[0])).toEqual(['ORIGIN', 'LOG_LEVEL', 'SOURCE_COMMIT']);
  });

  it('reports problems in a message that lists each one', () => {
    const error = new ConfigError(['A: missing', 'B: wrong']);
    expect(error.name).toBe('ConfigError');
    expect(error.message).toBe('Invalid environment: A: missing; B: wrong');
  });

  it('explains what a valid build marker is', () => {
    expect(() => loadWebEnv({ ...db, ORIGIN: 'https://a.example', SOURCE_COMMIT: 'abc' })).toThrow('SOURCE_COMMIT: must be a full GitHub commit SHA or local');
  });

  it('rejects build markers with anything before or after a valid value', () => {
    const sha = 'b'.repeat(40);
    for (const value of [`x${sha}`, `${sha}x`, 'xlocal', 'localx', `${sha}${sha}`]) {
      expect(() => loadWebEnv({ ...db, ORIGIN: 'https://a.example', SOURCE_COMMIT: value })).toThrow(ConfigError);
    }
  });

  it('rejects schemes that only contain http or https', () => {
    for (const origin of ['xhttps://a.example', 'httpsx://a.example', 'xhttp://a.example']) {
      expect(() => loadWebEnv({ ...db, ORIGIN: origin })).toThrow(/ORIGIN/);
    }
  });

  it('accepts only bare origins', async () => {
    await fc.assert(
      fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), url => {
        const isBare = new URL(url).origin === url;
        if (isBare) expect(loadWebEnv({ ...db, ORIGIN: url, SOURCE_COMMIT: 'local' }).ORIGIN).toBe(url);
        else expect(() => loadWebEnv({ ...db, ORIGIN: url })).toThrow(/ORIGIN: must be a bare origin/);
      })
    );
    expect(() => loadWebEnv({ ...db, ORIGIN: 'https://a.example/' })).toThrow(/bare origin/);
    expect(loadWebEnv({ ...db, ORIGIN: 'https://a.example:8443', SOURCE_COMMIT: 'local' }).ORIGIN).toBe('https://a.example:8443');
  });

  it('rejects a missing origin', () => {
    expect(() => loadWebEnv({ ...db })).toThrow(/ORIGIN/);
  });

  it('rejects origins that are not http or https', () => {
    expect(() => loadWebEnv({ ...db, ORIGIN: 'ftp://clientsearch.example' })).toThrow(/ORIGIN/);
  });

  it('accepts only a full 40-character hex commit or local', async () => {
    await fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom(...'0123456789abcdefABCDEF'), minLength: 40, maxLength: 40 }), sha => {
        expect(loadWebEnv({ ...db, ORIGIN: 'https://a.example', SOURCE_COMMIT: sha }).SOURCE_COMMIT).toBe(sha);
      })
    );
    await fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom(...'0123456789abcdef'), minLength: 1, maxLength: 39 }), short => {
        expect(() => loadWebEnv({ ...db, ORIGIN: 'https://a.example', SOURCE_COMMIT: short })).toThrow(ConfigError);
      })
    );
  });
});

describe('database URLs', () => {
  const web = (url: string | undefined) => () => loadWebEnv({ ORIGIN: 'https://a.example', SOURCE_COMMIT: 'local', DATABASE_URL: url });
  const verified = 'postgresql://app:secret@clientsearch-db:5432/clientsearch?sslmode=verify-full&sslrootcert=/etc/ssl/certs/db-ca.crt';

  it('accepts a verified TLS connection to any host', () => {
    expect(web(verified)()).toMatchObject({ DATABASE_URL: verified });
  });

  it('accepts a plain connection only to this machine', () => {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      const url = `postgres://app:secret@${host}:5432/clientsearch?sslmode=disable`;
      expect(web(url)().DATABASE_URL).toBe(url);
    }
    for (const host of ['clientsearch-db', '10.0.0.5', 'localhost.example', '127.0.0.2']) {
      expect(web(`postgres://app:secret@${host}:5432/clientsearch?sslmode=disable`)).toThrow('DATABASE_URL: must use sslmode=verify-full with sslrootcert=<CA file>; sslmode=disable is allowed only for a database on this machine');
    }
  });

  it('refuses an unverified connection to this machine unless TLS is explicitly disabled', () => {
    for (const query of ['', '?sslmode=require', '?sslmode=prefer']) {
      expect(web(`postgres://app:secret@127.0.0.1:5432/clientsearch${query}`)).toThrow(/DATABASE_URL: must use sslmode=verify-full/);
    }
  });

  it('refuses every TLS mode that skips checking the server, and verify-full without a CA file', () => {
    for (const query of ['', '?sslmode=require', '?sslmode=prefer', '?sslmode=verify-ca&sslrootcert=/ca.crt', '?sslmode=no-verify', '?sslmode=verify-full', '?sslmode=verify-full&sslrootcert=']) {
      expect(web(`postgres://app:secret@clientsearch-db:5432/clientsearch${query}`)).toThrow(/DATABASE_URL: must use sslmode=verify-full/);
    }
  });

  it('refuses any query setting other than sslmode and sslrootcert, naming it, since the driver would let it override what was checked', () => {
    for (const key of ['host', 'hostaddr', 'port', 'user', 'password', 'dbname', 'options', 'uselibpqcompat', 'ssl', 'sslcert', 'sslkey', 'sslnegotiation']) {
      expect(web(`${verified}&${key}=x`)).toThrow(`DATABASE_URL: must not set ${key}; only sslmode and sslrootcert are allowed`);
    }
    expect(web('postgres://app:secret@127.0.0.1/x?sslmode=disable&host=remote.example')).toThrow('DATABASE_URL: must not set host; only sslmode and sslrootcert are allowed');
  });

  it('refuses a URL without a database name', () => {
    expect(web('postgres://app:secret@127.0.0.1:5432?sslmode=disable')).toThrow('DATABASE_URL: must name the database');
    expect(web('postgres://app:secret@127.0.0.1:5432/?sslmode=disable')).toThrow('DATABASE_URL: must name the database');
    expect(web('postgres://app:secret@127.0.0.1:5432/x?sslmode=disable')().DATABASE_URL).toBe('postgres://app:secret@127.0.0.1:5432/x?sslmode=disable');
  });

  it('refuses a role, password or database with a bare % or an escape that is not UTF-8, which the driver could not decode', () => {
    for (const url of ['postgres://a%zz:secret@127.0.0.1/cs?sslmode=disable', 'postgres://app:50%off@127.0.0.1/cs?sslmode=disable', 'postgres://app:secret@127.0.0.1/c%s?sslmode=disable', 'postgres://a%FF:secret@127.0.0.1/cs?sslmode=disable', 'postgres://app:x%C3@127.0.0.1/cs?sslmode=disable', 'postgres://app:secret@127.0.0.1/c%FFs?sslmode=disable']) {
      expect(web(url)).toThrow('DATABASE_URL: must percent-encode the role, password and database as UTF-8, writing % as %25');
    }
    expect(web('postgres://app:caf%C3%A9@127.0.0.1/cs?sslmode=disable')().DATABASE_URL).toBe('postgres://app:caf%C3%A9@127.0.0.1/cs?sslmode=disable');
    expect(web('postgres://app:a%2fB%2F%40@127.0.0.1/cs?sslmode=disable')().DATABASE_URL).toBe('postgres://app:a%2fB%2F%40@127.0.0.1/cs?sslmode=disable');
    expect(web('postgres://app:50%25off@127.0.0.1/cs?sslmode=disable')().DATABASE_URL).toBe('postgres://app:50%25off@127.0.0.1/cs?sslmode=disable');
  });

  it('refuses a repeated sslmode or sslrootcert, since the driver would use the last one', () => {
    expect(web(`${verified}&sslmode=disable`)).toThrow('DATABASE_URL: must set sslmode only once');
    expect(web(`${verified}&sslrootcert=`)).toThrow('DATABASE_URL: must set sslrootcert only once');
  });

  it('refuses a URL without a role or password, or that is not Postgres', () => {
    expect(web('postgres://clientsearch-db:5432/clientsearch?sslmode=verify-full&sslrootcert=/ca.crt')).toThrow('DATABASE_URL: must name the database role and its password');
    expect(web('postgres://app@127.0.0.1:5432/clientsearch?sslmode=disable')).toThrow('DATABASE_URL: must name the database role and its password');
    expect(web('postgres://:secret@127.0.0.1:5432/clientsearch?sslmode=disable')).toThrow('DATABASE_URL: must name the database role and its password');
    expect(web('mysql://app:secret@127.0.0.1/clientsearch?sslmode=disable')).toThrow(/DATABASE_URL/);
    expect(web(undefined)).toThrow(/DATABASE_URL/);
  });

  it('validates the migration and setup connections the same way', () => {
    expect(loadMigrationEnv({ MIGRATION_DATABASE_URL: verified })).toEqual({ MIGRATION_DATABASE_URL: verified });
    expect(() => loadMigrationEnv({ MIGRATION_DATABASE_URL: 'postgres://o:p@db/x?sslmode=require' })).toThrow(/^Invalid environment: MIGRATION_DATABASE_URL: /);
    expect(loadSetupEnv({ DATABASE_SETUP_URL: verified, MIGRATION_DATABASE_URL: verified, DATABASE_URL: LOCAL_DB })).toEqual({ DATABASE_SETUP_URL: verified, MIGRATION_DATABASE_URL: verified, DATABASE_URL: LOCAL_DB });
    expect(() => loadSetupEnv({})).toThrow(/DATABASE_SETUP_URL.*MIGRATION_DATABASE_URL.*DATABASE_URL/);
  });
});

describe('parseEnv', () => {
  it('names nested settings by their dotted path and root problems as (root)', () => {
    expect(() => parseEnv(z.object({ a: z.object({ b: z.string() }) }), { a: undefined })).toThrow(/^Invalid environment: a: /);
    expect(() => parseEnv(z.object({ a: z.object({ b: z.string() }) }), { a: {} as unknown as string })).toThrow(/a\.b: /);
    expect(() => parseEnv(z.object({}).refine(() => false, 'never valid'), {})).toThrow('(root): never valid');
  });
});

describe('logLevelOf', () => {
  it('returns each pino level, debug when unset, and undefined for anything else', async () => {
    for (const level of ['fatal', 'error', 'warn', 'info', 'debug', 'trace']) expect(logLevelOf({ LOG_LEVEL: level })).toBe(level);
    expect(logLevelOf({})).toBe('debug');
    await fc.assert(
      fc.property(fc.string().filter(value => !['fatal', 'error', 'warn', 'info', 'debug', 'trace'].includes(value)), value => {
        expect(logLevelOf({ LOG_LEVEL: value })).toBeUndefined();
      })
    );
  });
});

describe('sourceCommitOf', () => {
  it('accepts exactly what startup validation accepts', () => {
    const upper = 'ABCDEF0123'.repeat(4);
    expect(sourceCommitOf({ SOURCE_COMMIT: upper })).toBe(upper);
    expect(sourceCommitOf({ SOURCE_COMMIT: 'local' })).toBe('local');
    for (const value of [undefined, '', 'LOCAL', 'Local', 'g'.repeat(40)]) {
      expect(() => sourceCommitOf({ SOURCE_COMMIT: value })).toThrow(ConfigError);
      expect(() => loadWebEnv({ ...db, ORIGIN: 'https://a.example', SOURCE_COMMIT: value })).toThrow(ConfigError);
    }
  });
});
