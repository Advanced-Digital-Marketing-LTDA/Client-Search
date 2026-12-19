import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { reportFor, statusOf, type CaughtKind } from './errors.js';

const kinds: CaughtKind[] = ['app', 'framework', 'unknown', 'validation'];

describe('statusOf', () => {
  it('treats unknown errors as 500 even when they carry a status', () => {
    expect(statusOf('unknown', { status: 404 })).toBe(500);
  });
  it('reads the status of framework and app errors', () => {
    expect(statusOf('framework', { status: 404, message: 'Not Found' })).toBe(404);
    expect(statusOf('app', { status: 403, message: 'Forbidden' })).toBe(403);
  });
  it('uses 500 when an error has no numeric status', () => {
    expect(statusOf('app', { message: 'x' })).toBe(500);
    expect(statusOf('framework', null)).toBe(500);
    expect(statusOf('app', { status: '404' })).toBe(500);
    expect(statusOf('app', 'boom')).toBe(500);
  });
});

describe('reportFor', () => {
  it('logs missing pages at debug and shows Page not found', () => {
    for (const kind of kinds) expect(reportFor(kind, 404)).toEqual({ status: 404, level: 'debug', publicMessage: 'Page not found' });
  });
  it('logs every server failure and every unknown error at error level', () => {
    fc.assert(
      fc.property(fc.constantFrom(...kinds), fc.integer({ min: 500, max: 599 }), (kind, status) => {
        expect(reportFor(kind, status).level).toBe('error');
      })
    );
    expect(reportFor('unknown', 400)).toEqual({ status: 400, level: 'error', publicMessage: 'Something went wrong' });
    expect(reportFor('app', 503)).toEqual({ status: 503, level: 'error', publicMessage: 'Something went wrong' });
  });
  it('logs client errors other than 404 as warnings', () => {
    fc.assert(
      fc.property(fc.constantFrom<CaughtKind>('app', 'framework', 'validation'), fc.integer({ min: 400, max: 499 }).filter(s => s !== 404), (kind, status) => {
        expect(reportFor(kind, status)).toEqual({ status, level: 'warn', publicMessage: 'Something went wrong' });
      })
    );
  });
});
