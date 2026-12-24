import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { clientErrorReport, limitReports } from './client-error-report.js';
import { CLIENT_ERROR_MAX_BYTES, clientErrorLimits } from './client-error-limits.js';
import { clientErrorSchema, type ClientErrorReport } from './client-error.js';

const requestId = '3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const base = { requestId, kind: 'unknown' as const, status: undefined, url: 'https://a.example/x', routeId: '/x' };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const fits = (text: string, limit: { chars: number; bytes: number }) => text.length <= limit.chars && bytes(text) - 2 <= limit.bytes;

/** Checks that a text was sent whole when it fits, or else as the longest start that fits together with the mark. */
function expectFitted(whole: string, sent: string | null | undefined, limit: { chars: number; bytes: number }): void {
  if (fits(whole, limit)) {
    expect(sent).toBe(whole);
    return;
  }
  const kept = sent?.slice(0, -' [cut]'.length) ?? 'missing';
  const next = [...whole.slice(kept.length)][0] ?? '';
  expect(sent).toBe(`${whole.slice(0, kept.length)} [cut]`);
  expect(fits(`${kept} [cut]`, limit)).toBe(true);
  expect(fits(`${kept}${next} [cut]`, limit)).toBe(false);
}

function errorWith(message: string, stack: string): Error {
  const error = new Error(message);
  error.stack = stack;
  return error;
}

describe('clientErrorReport', () => {
  it('leaves the single-use token of an emailed link out of the address, and keeps the rest', () => {
    const report = (url: string) => clientErrorReport({ requestId: crypto.randomUUID(), kind: 'unknown', status: undefined, url, routeId: null, error: 'x' }).url;
    expect(report('https://a.example/signin/link?token=s3cretlink&next=%2Fapp')).toBe('https://a.example/signin/link?token=redacted&next=%2Fapp');
    expect(report('https://a.example/app?page=2')).toBe('https://a.example/app?page=2');
  });

  it('keeps an ordinary error whole', () => {
    expect(clientErrorReport({ ...base, status: 500, error: errorWith('Broken "thing"', 'Error: Broken\n    at a.js:1:2') })).toEqual({ requestId, kind: 'unknown', status: 500, url: 'https://a.example/x', routeId: '/x', message: 'Broken "thing"', stack: 'Error: Broken\n    at a.js:1:2' });
  });

  it('describes thrown values that are not errors, without a stack', () => {
    expect(clientErrorReport({ ...base, error: { message: 'from an app error' } })).toMatchObject({ message: 'from an app error', stack: undefined });
    expect(clientErrorReport({ ...base, error: 'plain text' }).message).toBe('plain text');
    expect(clientErrorReport({ ...base, error: null }).message).toBe('null');
    expect(clientErrorReport({ ...base, error: Object.create(null) }).message).toBe('A thrown object that cannot be read as text');
    expect(clientErrorReport({ ...base, routeId: null, error: 7 })).toMatchObject({ message: '7', routeId: null });
  });

  it('cuts long text at its limit, says so at the end, and never cuts through a character', () => {
    const report = clientErrorReport({ ...base, routeId: 'r'.repeat(300), url: `https://a.example/${'u'.repeat(3000)}`, error: errorWith('m'.repeat(2500), 's'.repeat(9000)) });
    expect([report.routeId?.length, report.url.length, report.message.length, report.stack?.length]).toEqual([200, 2000, 2000, 8000]);
    expect([report.routeId, report.message, report.stack]).toEqual([`${'r'.repeat(194)} [cut]`, `${'m'.repeat(1994)} [cut]`, `${'s'.repeat(7994)} [cut]`]);
    expect(clientErrorReport({ ...base, error: '日'.repeat(2000) }).message).toBe(`${'日'.repeat(1331)} [cut]`);
    expect(clientErrorReport({ ...base, error: 'm'.repeat(2000) }).message).toBe('m'.repeat(2000));
    expect(clientErrorReport({ ...base, error: `${'m'.repeat(1993)}😀${'m'.repeat(9)}` }).message).toBe(`${'m'.repeat(1993)} [cut]`);
  });

  it('builds a report the server accepts for any text in any language', async () => {
    const text = (maxLength: number) => fc.oneof(fc.string({ unit: 'binary', maxLength }), fc.tuple(fc.constantFrom('日', '😀', '\u0001', '"', '\ud800', 'é'), fc.nat(maxLength)).map(([unit, count]) => unit.repeat(count)));
    await fc.assert(
      fc.property(text(3000), text(9000), text(3000), fc.option(text(400)), (message, stack, url, routeId) => {
        const report = clientErrorReport({ ...base, url, routeId, error: errorWith(message, stack) });
        expect(clientErrorSchema.safeParse(report).success).toBe(true);
        expect(bytes(report)).toBeLessThanOrEqual(CLIENT_ERROR_MAX_BYTES);
        expectFitted(message, report.message, clientErrorLimits.message);
        expectFitted(stack, report.stack, clientErrorLimits.stack);
        expectFitted(url, report.url, clientErrorLimits.url);
        if (routeId !== null) expectFitted(routeId, report.routeId, clientErrorLimits.routeId);
      })
    );
  });
});

describe('limitReports', () => {
  const reportOf = (message: string, stack = 'at a.js:1') => clientErrorReport({ ...base, error: errorWith(message, stack) });

  it('sends each different error once, however often it repeats', () => {
    const sent: ClientErrorReport[] = [];
    const report = limitReports(each => sent.push(each), 5);
    const [first, elsewhere, second] = [reportOf('a'), reportOf('a', 'at b.js:9'), reportOf('b')];
    for (const each of [first, first, elsewhere, second, first, second]) report(each);
    expect(sent).toEqual([first, elsewhere, second]);
  });

  it('sends as many different errors as the limit, then says once that the rest are left out', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 0, max: 60 }), (limit, count) => {
        const sent: ClientErrorReport[] = [];
        const report = limitReports(each => sent.push(each), limit);
        const all = Array.from({ length: count }, (_, at) => reportOf(`error ${at}`));
        for (const each of all) report(each);
        expect(sent.slice(0, limit)).toEqual(all.slice(0, limit));
        expect(sent.slice(limit).map(each => each.message)).toEqual(count > limit ? [`More than ${limit} different uncaught errors on this page; the rest are only in the browser console`] : []);
        for (const each of sent) expect(clientErrorSchema.safeParse(each).success).toBe(true);
      })
    );
  });
});
