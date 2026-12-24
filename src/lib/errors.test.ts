import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { levelForStatus, reportFor, statusOf, type CaughtKind } from './errors.js';

describe('levelForStatus', () => {
  it('logs server failures as errors, 404s and successes at debug, and other client errors as warnings', async () => {
    expect(levelForStatus(500)).toBe('error');
    expect(levelForStatus(499)).toBe('warn');
    expect(levelForStatus(404)).toBe('debug');
    expect(levelForStatus(400)).toBe('warn');
    expect(levelForStatus(399)).toBe('debug');
    await fc.assert(fc.property(fc.integer({ min: 500, max: 599 }), status => {
      expect(levelForStatus(status)).toBe('error');
    }));
    await fc.assert(fc.property(fc.integer({ min: 400, max: 499 }).filter(s => s !== 404), status => {
      expect(levelForStatus(status)).toBe('warn');
    }));
    await fc.assert(fc.property(fc.integer({ min: 100, max: 399 }), status => {
      expect(levelForStatus(status)).toBe('debug');
    }));
  });
});

describe('statusOf', () => {
  it('reads the status SvelteKit attaches to app, framework and validation errors', () => {
    expect(statusOf('app', { status: 503, message: 'x' })).toBe(503);
    expect(statusOf('framework', { status: 404, message: 'Not Found' })).toBe(404);
    expect(statusOf('validation', { status: 400, message: 'Bad Request' })).toBe(400);
  });
  it('has no status for unknown errors, whatever they carry', () => {
    expect(statusOf('unknown', { status: 404 })).toBeUndefined();
  });
  it('has no status when the error carries no numeric status', () => {
    expect(statusOf('framework', { message: 'x' })).toBeUndefined();
    expect(statusOf('framework', null)).toBeUndefined();
    expect(statusOf('framework', 'boom')).toBeUndefined();
    expect(statusOf('framework', { status: '404' })).toBeUndefined();
  });
});

describe('reportFor', () => {
  it('always logs unknown errors as errors and hides their message', async () => {
    await fc.assert(
      fc.property(fc.option(fc.integer({ min: 100, max: 599 }), { nil: undefined }), status => {
        expect(reportFor('unknown', status)).toEqual({ level: 'error', publicMessage: 'Something went wrong' });
      })
    );
  });
  it('passes app, framework and validation messages through, at the level their status deserves', async () => {
    await fc.assert(
      fc.property(fc.constantFrom<CaughtKind>('app', 'framework', 'validation'), fc.integer({ min: 100, max: 599 }), (kind, status) => {
        expect(reportFor(kind, status)).toEqual({ level: levelForStatus(status) });
      })
    );
  });
  it('logs a caught error with no known status as a warning', () => {
    expect(reportFor('app', undefined)).toEqual({ level: 'warn' });
  });
});
