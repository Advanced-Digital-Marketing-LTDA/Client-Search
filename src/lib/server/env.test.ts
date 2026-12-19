import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigError, loadCoreEnv, logLevelOf, parseEnv, sourceCommitOf } from './env.js';

describe('loadCoreEnv', () => {
  it('reads a complete environment', () => {
    const sha = 'a'.repeat(40);
    expect(loadCoreEnv({ ORIGIN: 'https://clientsearch.example', LOG_LEVEL: 'info', SOURCE_COMMIT: sha })).toEqual({
      ORIGIN: 'https://clientsearch.example',
      LOG_LEVEL: 'info',
      SOURCE_COMMIT: sha
    });
  });

  it('uses debug logging when LOG_LEVEL is unset', () => {
    expect(loadCoreEnv({ ORIGIN: 'http://localhost:3000', SOURCE_COMMIT: 'local' })).toEqual({ ORIGIN: 'http://localhost:3000', LOG_LEVEL: 'debug', SOURCE_COMMIT: 'local' });
  });

  it('refuses to start without a build marker', () => {
    expect(() => loadCoreEnv({ ORIGIN: 'http://localhost:3000' })).toThrow(/^Invalid environment: SOURCE_COMMIT: /);
  });

  it('names every invalid setting in one error', () => {
    const error = (() => {
      try {
        loadCoreEnv({ ORIGIN: 'not a url', LOG_LEVEL: 'loud', SOURCE_COMMIT: 'abc' });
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
    expect(() => loadCoreEnv({ ORIGIN: 'https://a.example', SOURCE_COMMIT: 'abc' })).toThrow('SOURCE_COMMIT: must be a full GitHub commit SHA or local');
  });

  it('rejects build markers with anything before or after a valid value', () => {
    const sha = 'b'.repeat(40);
    for (const value of [`x${sha}`, `${sha}x`, 'xlocal', 'localx', `${sha}${sha}`]) {
      expect(() => loadCoreEnv({ ORIGIN: 'https://a.example', SOURCE_COMMIT: value })).toThrow(ConfigError);
    }
  });

  it('rejects schemes that only contain http or https', () => {
    for (const origin of ['xhttps://a.example', 'httpsx://a.example', 'xhttp://a.example']) {
      expect(() => loadCoreEnv({ ORIGIN: origin })).toThrow(/ORIGIN/);
    }
  });

  it('accepts only bare origins', async () => {
    await fc.assert(
      fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), url => {
        const isBare = new URL(url).origin === url;
        if (isBare) expect(loadCoreEnv({ ORIGIN: url, SOURCE_COMMIT: 'local' }).ORIGIN).toBe(url);
        else expect(() => loadCoreEnv({ ORIGIN: url })).toThrow(/ORIGIN: must be a bare origin/);
      })
    );
    expect(() => loadCoreEnv({ ORIGIN: 'https://a.example/' })).toThrow(/bare origin/);
    expect(loadCoreEnv({ ORIGIN: 'https://a.example:8443', SOURCE_COMMIT: 'local' }).ORIGIN).toBe('https://a.example:8443');
  });

  it('rejects a missing origin', () => {
    expect(() => loadCoreEnv({})).toThrow(/ORIGIN/);
  });

  it('rejects origins that are not http or https', () => {
    expect(() => loadCoreEnv({ ORIGIN: 'ftp://clientsearch.example' })).toThrow(/ORIGIN/);
  });

  it('accepts only a full 40-character hex commit or local', async () => {
    await fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom(...'0123456789abcdefABCDEF'), minLength: 40, maxLength: 40 }), sha => {
        expect(loadCoreEnv({ ORIGIN: 'https://a.example', SOURCE_COMMIT: sha }).SOURCE_COMMIT).toBe(sha);
      })
    );
    await fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom(...'0123456789abcdef'), minLength: 1, maxLength: 39 }), short => {
        expect(() => loadCoreEnv({ ORIGIN: 'https://a.example', SOURCE_COMMIT: short })).toThrow(ConfigError);
      })
    );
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
      expect(() => loadCoreEnv({ ORIGIN: 'https://a.example', SOURCE_COMMIT: value })).toThrow(ConfigError);
    }
  });
});
