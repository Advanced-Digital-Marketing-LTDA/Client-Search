import type { RequestEvent } from '@sveltejs/kit';
import { isHttpError } from '@sveltejs/kit';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLIENT_ERROR_MAX_BYTES } from '#lib/client-error-limits.js';
import { captureLogs } from '#lib/server/testing/log-capture.js';
import { localsFor, requestEvent } from '#lib/server/testing/request-event.js';
import { startWebApp, testAddress, type WebApp } from '#lib/server/testing/web.js';
import { POST } from './+server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

const report = {
  requestId: '3f1c2b9a-6d1e-4c3b-9a7f-2e8d4c6b1a90',
  kind: 'unknown',
  url: 'https://a.example/inbox',
  routeId: '/inbox',
  message: 'Cannot read properties of undefined',
  stack: 'TypeError: Cannot read properties of undefined\n    at x'
};

async function post(body: string, contentType: string | null = 'application/json') {
  const capture = captureLogs();
  const headers: Record<string, string> = contentType === null ? {} : { 'content-type': contentType };
  const request = new Request('https://a.example/api/client-errors', { method: 'POST', headers, body: new TextEncoder().encode(body) });
  const address = testAddress();
  const event = { ...requestEvent(request, '/api/client-errors', localsFor(capture.logger)), getClientAddress: () => address };
  // The rate limit's own line comes first; these tests are about the report.
  const lines = () => capture.lines().filter(line => line.msg !== 'Rate limit counted');
  try {
    const response = await POST(event as RequestEvent<Record<string, never>, '/api/client-errors'>);
    return { status: response.status, lines: lines() };
  } catch (thrown) {
    if (isHttpError(thrown)) return { status: thrown.status, message: thrown.body.message, lines: lines() };
    throw thrown;
  }
}

describe('POST /api/client-errors', () => {
  it('logs a valid report at error level and answers 204', async () => {
    const { status, lines } = await post(JSON.stringify(report));
    expect(status).toBe(204);
    expect(lines[0]).toMatchObject({ level: 50, msg: 'Browser error', client: { requestId: report.requestId, kind: 'unknown', routeId: '/inbox' } });
  });

  it('never logs what follows the path of the page, which can hold the key of a sign-in or report link', async () => {
    await fc.assert(fc.asyncProperty(fc.webPath(), fc.constantFrom('?', '#', '?a#', '#a?'), fc.uuid(), async (path, mark, key) => {
      const { status, lines } = await post(JSON.stringify({ ...report, url: `https://a.example${path}${mark}token=${key}\n${key}` }));
      expect(status).toBe(204);
      expect(lines[0]).toMatchObject({ client: { url: `https://a.example${path}` } });
      expect(JSON.stringify(lines)).not.toContain(key);
    }));
  });

  it('logs a report at the level the server uses for the same error', async () => {
    const levels = [];
    for (const extra of [{ kind: 'framework', status: 404 }, { kind: 'framework', status: 500 }, { kind: 'app' }, { kind: 'unknown', status: 404 }]) {
      const { status, lines } = await post(JSON.stringify({ ...report, ...extra }));
      expect(status).toBe(204);
      levels.push(lines[0]?.level);
    }
    expect(levels).toEqual([20, 50, 40, 50]);
  });

  it('accepts JSON with a charset', async () => {
    for (const contentType of ['application/json; charset=utf-8', 'application/json;charset=utf-8', 'application/json ; charset=utf-8', 'Application/JSON']) expect((await post(JSON.stringify(report), contentType)).status).toBe(204);
  });

  it('refuses other or missing content types with 415', async () => {
    for (const contentType of ['text/plain', 'text/plain; application/json', 'application/jsonx', 'application/json-seq', null]) {
      expect(await post(JSON.stringify(report), contentType)).toMatchObject({ status: 415, message: 'Send the report as application/json' });
    }
  });

  it('accepts a report of exactly the size limit and refuses one byte more with 413', async () => {
    const atLimit = JSON.stringify(report).padEnd(CLIENT_ERROR_MAX_BYTES, ' ');
    expect((await post(atLimit)).status).toBe(204);
    expect(await post(`${atLimit} `)).toMatchObject({ status: 413, message: 'Report too large' });
  });

  it('refuses a body that is not JSON with 400 and logs the parse failure', async () => {
    const { status, message, lines } = await post('{not json');
    expect(status).toBe(400);
    expect(message).toBe('Report is not valid JSON');
    expect(lines[0]).toMatchObject({ level: 40, msg: 'Client error report is not JSON', err: { type: 'SyntaxError' } });
  });

  it('refuses any report with a wrong or extra field with 400 and logs which field', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant({ ...report, requestId: 'nope' }),
          fc.constant({ ...report, kind: 'validation' }),
          fc.constant({ ...report, status: 99 }),
          fc.constant({ ...report, extra: true }),
          fc.constant({ ...report, url: 'x'.repeat(2001) }),
          fc.constant({ ...report, routeId: undefined })
        ),
        async bad => {
          const { status, message, lines } = await post(JSON.stringify(bad));
          expect(status).toBe(400);
          expect(message).toBe('Report does not match the expected shape');
          expect(lines[0]).toMatchObject({ level: 40, msg: 'Client error report rejected' });
          expect((lines[0]?.issues as unknown[]).length).toBeGreaterThan(0);
        }
      )
    );
  });

  it('logs the path and message of each rejected field', async () => {
    const { lines } = await post(JSON.stringify({ ...report, requestId: 'nope' }));
    expect(lines[0]?.issues).toStrictEqual([{ path: ['requestId'], message: expect.any(String) }]);
  });
});
