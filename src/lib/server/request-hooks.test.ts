import type { RequestEvent } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { createHandle, createHandleError } from './request-hooks.js';
import { captureLogs } from './testing/log-capture.js';
import { localsFor, requestEvent } from './testing/request-event.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function run(status: number, response?: Response, url = 'https://a.example/things?x=1') {
  const capture = captureLogs();
  const handle = createHandle(capture.logger);
  const event = requestEvent(new Request(url, { method: 'POST' }), '/things');
  const out = await handle({ event, resolve: async () => response ?? new Response('body', { status }) });
  return { out, event, lines: capture.lines() };
}

describe('createHandle', () => {
  it('gives each request its own UUID, returned as x-request-id and stamped on every log line', async () => {
    const first = await run(200);
    const second = await run(200);
    const id = first.out.headers.get('x-request-id');
    expect(id).toMatch(UUID_V4);
    expect(second.out.headers.get('x-request-id')).not.toBe(id);
    expect(first.event.locals.requestId).toBe(id);
    expect(first.lines).toHaveLength(2);
    for (const line of first.lines) expect(line).toMatchObject({ requestId: id, method: 'POST', path: '/things' });
  });

  it('logs arrival with the route and completion with status and duration', async () => {
    const { lines } = await run(201);
    expect(lines[0]).toMatchObject({ level: 20, msg: 'Request received', route: '/things' });
    expect(lines[1]).toMatchObject({ level: 20, msg: 'Request completed', status: 201 });
    expect(lines[1]?.ms).toBeGreaterThanOrEqual(0);
    expect(lines[1]?.ms).toBeLessThan(5000);
  });

  it('logs completion at error for 5xx, warn for 4xx and debug for 404', async () => {
    expect((await run(503)).lines[1]?.level).toBe(50);
    expect((await run(500)).lines[1]?.level).toBe(50);
    expect((await run(422)).lines[1]?.level).toBe(40);
    expect((await run(404)).lines[1]?.level).toBe(20);
  });

  it('keeps the status, body and headers of the resolved response', async () => {
    const { out } = await run(0, new Response('payload', { status: 202, statusText: 'Accepted', headers: { 'content-type': 'text/plain', 'x-a': '1' } }));
    expect(out.status).toBe(202);
    expect(out.statusText).toBe('Accepted');
    expect(out.headers.get('x-a')).toBe('1');
    expect(await out.text()).toBe('payload');
  });

  it('adds the request id even when the resolved response has immutable headers', async () => {
    const { out } = await run(0, Response.redirect('https://a.example/elsewhere', 302));
    expect(out.status).toBe(302);
    expect(out.headers.get('location')).toBe('https://a.example/elsewhere');
    expect(out.headers.get('x-request-id')).toMatch(UUID_V4);
  });
});

describe('security headers', () => {
  const expected = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'x-frame-options': 'DENY',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), publickey-credentials-get=(self), publickey-credentials-create=(self)'
  };
  const sent = (out: Response) => Object.fromEntries(Object.keys(expected).concat('strict-transport-security').map(name => [name, out.headers.get(name)]));

  it('sends them on every response, with HSTS only over https', async () => {
    expect(sent((await run(200)).out)).toEqual({ ...expected, 'strict-transport-security': 'max-age=31536000; includeSubDomains' });
    expect(sent((await run(500)).out)).toEqual({ ...expected, 'strict-transport-security': 'max-age=31536000; includeSubDomains' });
    expect(sent((await run(200, undefined, 'http://localhost:4330/')).out)).toEqual({ ...expected, 'strict-transport-security': null });
  });

  it('sends them on responses whose headers were immutable', async () => {
    expect(sent((await run(0, Response.redirect('https://a.example/elsewhere', 302))).out)).toEqual({ ...expected, 'strict-transport-security': 'max-age=31536000; includeSubDomains' });
  });
});

describe('createHandleError', () => {
  function setup(withLocals = true) {
    const capture = captureLogs();
    const handleError = createHandleError(capture.logger, () => 'fresh-id');
    const locals = withLocals ? localsFor(capture.logger, 'req-1') : {};
    const event = requestEvent(new Request('https://a.example/x'), '/x', locals) as RequestEvent;
    return { capture, handleError, event };
  }

  it('hides an unknown error message from the visitor and logs it at error with the stack', async () => {
    const { capture, handleError, event } = setup();
    const result = await handleError({ kind: 'unknown', error: new Error('db password=hunter2 failed'), event });
    expect(result).toStrictEqual({ message: 'Something went wrong', requestId: 'req-1' });
    const line = capture.lines()[0];
    expect(line).toMatchObject({ level: 50, requestId: 'req-1', kind: 'unknown', route: '/x', msg: 'Request error' });
    expect(String((line?.err as Record<string, unknown>).stack)).toContain('db password');
  });

  it('keeps an app error message for the visitor and logs it as a warning', async () => {
    const { capture, handleError, event } = setup();
    const result = await handleError({ kind: 'app', error: { status: 403, message: 'Plan limit reached', requestId: 'r' }, event });
    expect(result).toStrictEqual({ requestId: 'req-1' });
    expect(capture.lines()[0]).toMatchObject({ level: 40, kind: 'app', requestId: 'req-1' });
  });

  it('logs a framework 404 at debug and other framework errors at their status level', async () => {
    const { capture, handleError, event } = setup();
    await handleError({ kind: 'framework', error: { status: 404, message: 'Not Found' }, event });
    await handleError({ kind: 'framework', error: { status: 405, message: 'Method Not Allowed' }, event });
    expect(capture.lines().map(line => [line.level, line.status])).toEqual([
      [20, 404],
      [40, 405]
    ]);
  });

  it('logs validation issues by path and message', async () => {
    const { capture, handleError, event } = setup();
    await handleError({
      kind: 'validation',
      error: { status: 400, message: 'Bad Request' },
      issues: [{ path: ['email'], message: 'Invalid email' }],
      remote: { name: 'signIn', file: 'src/x.remote.ts' },
      event
    });
    expect(capture.lines()[0]).toMatchObject({ level: 40, issues: [{ path: ['email'], message: 'Invalid email' }], remote: { name: 'signIn' } });
  });

  it('logs loudly, with a fresh id, an error raised before handle set up the request', async () => {
    const { capture, handleError, event } = setup(false);
    const result = await handleError({ kind: 'framework', error: { status: 404, message: 'Not Found' }, event });
    expect(result).toStrictEqual({ requestId: 'fresh-id' });
    expect(capture.lines()).toMatchObject([
      { level: 50, requestId: 'fresh-id', method: 'GET', path: '/x', route: '/x', msg: 'Error raised before the request hook set a request id' },
      { level: 20, requestId: 'fresh-id', status: 404, msg: 'Request error' }
    ]);
  });
});
