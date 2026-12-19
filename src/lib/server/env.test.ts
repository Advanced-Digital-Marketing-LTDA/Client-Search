import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigError, loadCoreEnv, parseEnv, readLogLevel } from './env.js';

describe('loadCoreEnv', () => {
  it('reads a complete environment', () => {
    const sha = 'a'.repeat(40);
    expect(loadCoreEnv({ ORIGIN: 'https://clientsearch.example', LOG_LEVEL: 'info', SOURCE_COMMIT: sha })).toEqual({
      ORIGIN: 'https://clientsearch.example',
      LOG_LEVEL: 'info',
      SOURCE_COMMIT: sha
    });
  });

  it('uses debug logging and a local build marker when those are unset', () => {
    expect(loadCoreEnv({ ORIGIN: 'http://localhost:3000' })).toEqual({ ORIGIN: 'http://localhost:3000', LOG_LEVEL: 'debug', SOURCE_COMMIT: 'local' });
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

  it('rejects a missing origin', () => {
    expect(() => loadCoreEnv({})).toThrow(/ORIGIN/);
  });

  it('rejects origins that are not http or https', () => {
    expect(() => loadCoreEnv({ ORIGIN: 'ftp://clientsearch.example' })).toThrow(/ORIGIN/);
  });

  it('accepts only a full 40-character hex commit or local', () => {
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom(...'0123456789abcdefABCDEF'), minLength: 40, maxLength: 40 }), sha => {
        expect(loadCoreEnv({ ORIGIN: 'https://a.example', SOURCE_COMMIT: sha }).SOURCE_COMMIT).toBe(sha);
      })
    );
    fc.assert(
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

describe('readLogLevel', () => {
  it('accepts each pino level and rejects anything else', () => {
    for (const level of ['fatal', 'error', 'warn', 'info', 'debug', 'trace']) expect(readLogLevel({ LOG_LEVEL: level })).toBe(level);
    fc.assert(
      fc.property(fc.string().filter(value => !['fatal', 'error', 'warn', 'info', 'debug', 'trace'].includes(value)), value => {
        expect(() => readLogLevel({ LOG_LEVEL: value })).toThrow(ConfigError);
      })
    );
  });
});
