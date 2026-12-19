import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { logRefusedCrossSite, startServer } from './cross-site.js';
import { captureLogs } from './testing/log-capture.js';

let server: Server | undefined;
afterEach(async () => {
  if (server) await new Promise(resolve => server!.close(resolve));
  server = undefined;
});

/** A real server whose handler answers with the status in the query, setting headers one by one as SvelteKit's does. */
async function serve() {
  const logs = captureLogs();
  server = createServer((req, res) => {
    const query = new URLSearchParams(req.url!.split('?')[1]);
    if (query.has('id')) res.setHeader('x-request-id', 'abc');
    res.writeHead(Number(query.get('status'))).end('body');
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
  /** Sends a request line as typed, for targets fetch would rewrite or refuse. */
  const sendRaw = (target: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect((server!.address() as AddressInfo).port, '127.0.0.1');
      let reply = '';
      socket.on('data', chunk => (reply += String(chunk)));
      socket.on('end', () => resolve(reply));
      socket.on('error', reject);
      socket.end(`POST ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
  return { logs, send, sendRaw };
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

  it('logs the path as sent, even one no URL parser accepts, and keeps serving', async () => {
    const { logs, send, sendRaw } = await serve();
    expect(await sendRaw('http://[bad/signin?status=403&token=secret')).toMatch(/^HTTP\/1\.1 403/);
    expect(await sendRaw('//other.example/x?status=403')).toMatch(/^HTTP\/1\.1 403/);
    await new Promise(resolve => setImmediate(resolve));
    expect(logs.lines().slice(1).map(line => line.path)).toEqual(['http://[bad/signin', '//other.example/x']);
    expect(logs.raw()).not.toContain('secret');
    expect(await send('/x?status=200')).toBe(200);
  });

  it('cuts the path, origin and forwarded address to 200 characters, since the caller writes them', async () => {
    const { logs, send } = await serve();
    const long = (start: string) => start + 'a'.repeat(1000);
    await send(`${long('/')}?status=403`, { method: 'POST', headers: { origin: long('https://'), 'x-forwarded-for': long('203.0.113.9, ') } });
    expect(logs.lines()[1]).toMatchObject({ path: long('/').slice(0, 200), origin: long('https://').slice(0, 200), forwardedFor: long('203.0.113.9, ').slice(0, 200) });
  });

  it('records a missing origin or forwarded address as null', async () => {
    const { logs, send } = await serve();
    await send('/signin?status=403', { method: 'POST' });
    expect(logs.lines()[1]).toMatchObject({ origin: null, forwardedFor: null });
  });
});

describe('startServer', () => {
  const folder = mkdtempSync(join(tmpdir(), 'clientsearch-serve-'));
  const entry = (name: string, source: string) => {
    const file = join(folder, `${name}.mjs`);
    writeFileSync(file, source);
    return pathToFileURL(file).href;
  };

  it('loads the built server and logs its refused cross-site requests', async () => {
    const logs = captureLogs();
    const file = entry('good', "import { createServer } from 'node:http'; export const server = createServer((req, res) => res.writeHead(403).end());");
    const loaded = await startServer(file, logs.logger);
    server = loaded;
    await new Promise<void>(resolve => loaded.listen(0, '127.0.0.1', resolve));
    await fetch(`http://127.0.0.1:${(loaded.address() as AddressInfo).port}/signin`, { method: 'POST' });
    await new Promise(resolve => setImmediate(resolve));
    expect(logs.lines().map(line => line.msg)).toEqual(['Loading the web server', 'Logging cross-site requests the app refuses', 'Cross-site request refused']);
    expect(logs.lines()[0]).toMatchObject({ level: 20, entry: file });
  });

  it('logs and rethrows when the server fails to load', async () => {
    const logs = captureLogs();
    const file = entry('throws', "throw new Error('boom');");
    await expect(startServer(file, logs.logger)).rejects.toThrow('boom');
    expect(logs.lines()[1]).toMatchObject({ level: 60, msg: 'Web server failed to start', entry: file, err: { message: 'boom' } });
  });

  it('logs and throws when the module has no server to watch', async () => {
    const logs = captureLogs();
    const file = entry('empty', 'export const server = {};');
    await expect(startServer(file, logs.logger)).rejects.toThrow(`${file} does not export the web server as "server"`);
    expect(logs.lines()[1]).toMatchObject({ level: 60, msg: 'Web server failed to start', entry: file, err: { message: `${file} does not export the web server as "server"` } });
  });
});
