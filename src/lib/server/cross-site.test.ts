import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { logRefusedCrossSite } from './cross-site.js';
import { captureLogs } from './testing/log-capture.js';

let server: Server | undefined;
afterEach(async () => {
  await new Promise(resolve => server?.close(resolve));
  server = undefined;
});

/** A real server whose handler answers with the status given in the query, setting headers one by one as SvelteKit's does. */
async function serve() {
  const logs = captureLogs();
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.searchParams.has('id')) res.setHeader('x-request-id', 'abc');
    res.writeHead(Number(url.searchParams.get('status'))).end('body');
  });
  logRefusedCrossSite(server, logs.logger);
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = async (path: string, init?: RequestInit) => {
    const response = await fetch(new URL(path, base), init);
    await response.text();
    // The log line is written when the response finishes, which can be just after the client has read it.
    await new Promise(resolve => setImmediate(resolve));
    return response.status;
  };
  return { logs, send };
}

describe('logRefusedCrossSite', () => {
  it('logs a 403 the app never saw, with the method, path, origin and addresses, but not the query', async () => {
    const { logs, send } = await serve();
    expect(await send('/signin?status=403&token=secret', { method: 'POST', headers: { origin: 'https://evil.example', 'x-forwarded-for': '203.0.113.9' } })).toBe(403);
    expect(logs.lines()).toEqual([
      expect.objectContaining({ level: 20, msg: 'Logging cross-site requests the app refuses' }),
      expect.objectContaining({ level: 40, msg: 'Cross-site request refused', method: 'POST', path: '/signin', origin: 'https://evil.example', address: '127.0.0.1', forwardedFor: '203.0.113.9' })
    ]);
    expect(logs.raw()).not.toContain('secret');
  });

  it('logs nothing for a 403 the app answered, or for any other status', async () => {
    const { logs, send } = await serve();
    expect(await send('/settings?status=403&id', { method: 'POST' })).toBe(403);
    expect(await send('/x?status=200')).toBe(200);
    expect(await send('/x?status=404')).toBe(404);
    expect(logs.lines()).toHaveLength(1);
  });

  it('records a missing origin or forwarded address as null', async () => {
    const { logs, send } = await serve();
    await send('/signin?status=403', { method: 'POST' });
    expect(logs.lines()[1]).toMatchObject({ origin: null, forwardedFor: null });
  });
});
