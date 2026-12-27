import { once } from 'node:events';
import { createServer, request, type Server } from 'node:http';
import { createServer as createRawServer, type AddressInfo, type Socket } from 'node:net';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { captureLogs } from '../testing/log-capture.js';
import { isPublicAddress, openOutlet, PUBLIC_WEB, type Reach } from './outlet.js';

const open: { close: () => unknown }[] = [];
afterEach(() => {
  for (const server of open.splice(0)) server.close();
});

const portOf = (server: Server) => (server.address() as AddressInfo).port;
async function listening(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  open.push(server);
  return portOf(server);
}

/** A website on this machine that says which address and host it was asked for. */
const newSite = async () => listening(createServer((asked, answer) => answer.writeHead(200, { 'x-site': 'yes' }).end(`${asked.url} for ${asked.headers.host}, ${asked.headers['proxy-connection'] ?? 'direct'}`)));

/** An outlet onto this machine, where every name leads, with what a test changes of what it may reach. */
async function outletTo(port: number, reach: Partial<Reach> = {}, logs = captureLogs()): Promise<number> {
  return listening(openOutlet(logs.logger, { ports: [port], refuses: host => host === 'refused.example', isPublic: address => address === '127.0.0.1', addressesOf: async () => ['127.0.0.1'], ...reach }));
}

/** Asks an outlet for a tunnel, and returns its status with the tunnel. */
async function tunnel(outlet: number, target: string): Promise<{ status: number; socket: Socket }> {
  const asked = request({ host: '127.0.0.1', port: outlet, method: 'CONNECT', path: target }).end();
  const [answer, socket] = (await once(asked, 'connect')) as [{ statusCode: number }, Socket];
  open.push({ close: () => socket.destroy() });
  return { status: answer.statusCode, socket };
}
async function plain(outlet: number, address: string, method = 'GET'): Promise<{ status: number; body: string; site: unknown }> {
  const asked = request({ host: '127.0.0.1', port: outlet, method, path: address, headers: { host: new URL(address).host, 'proxy-connection': 'keep-alive' } }).end();
  const [answer] = (await once(asked, 'response')) as [AsyncIterable<Buffer> & { statusCode: number; headers: Record<string, string> }];
  let body = '';
  for await (const part of answer) body += part.toString();
  return { status: answer.statusCode, body, site: answer.headers['x-site'] };
}

describe('which addresses are public', () => {
  it('leaves out every range kept for private and special use', () => {
    for (const address of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.1', '192.0.2.1', '192.88.99.1', '192.168.1.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1', '255.255.255.255', '::', '::1', '::ffff:10.0.0.1', '::ffff:8.8.8.8', '64:ff9b::a00:1', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1', '2001::1', '2001:db8::1', '2002:a00:1::', '3fff::1', 'example.com', '']) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });
  it('takes the others', () => {
    for (const address of ['1.1.1.1', '8.8.8.8', '100.63.255.255', '100.128.0.1', '172.15.0.1', '172.32.0.1', '192.167.1.1', '223.255.255.255', '2606:4700::1111', '2001:4860:4860::8888']) expect(isPublicAddress(address), address).toBe(true);
  });
  it('takes no address of a private network, whichever it is', async () => {
    const part = fc.integer({ min: 0, max: 255 });
    await fc.assert(fc.property(part, part, part, fc.integer({ min: 16, max: 31 }), (a, b, c, d) => {
      for (const address of [`10.${a}.${b}.${c}`, `127.${a}.${b}.${c}`, `192.168.${a}.${b}`, `172.${d}.${a}.${b}`, `169.254.${a}.${b}`]) expect(isPublicAddress(address)).toBe(false);
    }));
  });
});

describe('the public web', () => {
  it('leaves out the platforms searched and the sites a business only has a page on, but not the maps of Google', () => {
    for (const host of ['www.reddit.com', 'reddit.com', 'www.reddit.com.', 'facebook.com.', 'upwork.com', 'm.facebook.com', 'www.instagram.com', 'x.com', 'yelp.com', 'goo.gl']) expect(PUBLIC_WEB.refuses(host), host).toBe(true);
    for (const host of ['joes.example', 'notreddit.com', 'www.google.com', 'connect.facebook.net', 'fonts.googleapis.com', 'google.com.evil.example']) expect(PUBLIC_WEB.refuses(host), host).toBe(false);
  });
});

describe('the outlet', () => {
  it('tunnels to a website by its name', async () => {
    const site = await newSite();
    const { status, socket } = await tunnel(await outletTo(site), `joes.example:${site}`);
    expect(status).toBe(200);
    socket.write('GET /menu HTTP/1.1\r\nHost: joes.example\r\nConnection: close\r\n\r\n');
    let said = '';
    for await (const part of socket) said += String(part);
    expect(said).toContain('/menu for joes.example');
  });

  it('passes a plain request on without what was meant for it', async () => {
    const site = await newSite();
    expect(await plain(await outletTo(site), `http://joes.example:${site}/menu?day=1`)).toEqual({ status: 200, body: `/menu?day=1 for joes.example:${site}, direct`, site: 'yes' });
  });

  it('breaks off an answer that cannot be passed on, and goes on', async () => {
    const odd = createRawServer(socket => {
      socket.once('data', said => socket.end(String(said).includes('/trailer') ? 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nTrailer: X-A\r\n\r\nok' : 'HTTP/1.1 099 Odd\r\n\r\n'));
    }).listen(0, '127.0.0.1');
    await once(odd, 'listening');
    open.push(odd);
    const { port } = odd.address() as AddressInfo;
    const logs = captureLogs();
    const outlet = await outletTo(port, {}, logs);
    for (const path of ['trailer', 'status']) await expect(plain(outlet, `http://joes.example:${port}/${path}`), path).rejects.toThrow('hang up');
    expect(logs.lines().map(({ level, msg }) => [level, msg])).toEqual(Array(2).fill([40, 'A website could not be reached']));
  });

  it('tries the next address of a website when one does not answer', async () => {
    const site = await newSite();
    const outlet = await outletTo(site, { isPublic: address => address !== '10.0.0.5', addressesOf: async () => ['127.0.0.2', '10.0.0.5', '127.0.0.1'] });
    expect((await plain(outlet, `http://joes.example:${site}/`)).status).toBe(200);
    expect((await tunnel(outlet, `joes.example:${site}`)).status).toBe(200);
  });

  it('refuses a host it may not reach, another port and a name that leads to a private address', async () => {
    const site = await newSite();
    const logs = captureLogs();
    const asked: string[] = [];
    const outlet = await outletTo(site, { addressesOf: async host => (asked.push(host), host === 'inside.example' ? ['10.0.0.5', '::1'] : ['127.0.0.1']) }, logs);
    for (const target of [`refused.example:${site}`, 'joes.example:5432', `inside.example:${site}`, `10.0.0.5:${site}`, `[::1]:${site}`]) {
      expect((await tunnel(outlet, target)).status, target).toBe(403);
      await expect(plain(outlet, `http://${target}/`), target).rejects.toThrow('hang up');
    }
    // One it refuses by its name is not even looked up.
    expect(new Set(asked)).toEqual(new Set(['inside.example']));
    expect(logs.lines().filter(({ msg }) => msg === 'Browser kept from an address')).toHaveLength(10);
  });

  it('goes to a public address alone when a name leads to others too', async () => {
    const site = await newSite();
    const outlet = await outletTo(site, { addressesOf: async () => ['10.0.0.5', '127.0.0.1'] });
    expect((await plain(outlet, `http://joes.example:${site}/`)).status).toBe(200);
  });

  it('answers 502 for a name nobody has and a website that does not answer, and says so in the logs', async () => {
    const gone = await newSite();
    open.splice(0).forEach(server => server.close());
    const logs = captureLogs();
    const outlet = await outletTo(gone, { addressesOf: async host => {
      if (host === 'nobody.example') throw new Error('getaddrinfo ENOTFOUND nobody.example');
      return ['127.0.0.1'];
    } }, logs);
    for (const host of ['nobody.example', 'joes.example']) {
      expect((await tunnel(outlet, `${host}:${gone}`)).status, host).toBe(502);
      await expect(plain(outlet, `http://${host}:${gone}/`), host).rejects.toThrow('hang up');
    }
    expect(logs.lines().filter(({ msg }) => msg === 'A website could not be reached')).toHaveLength(4);
  });

  it('answers 400 to what is no address', async () => {
    const outlet = await outletTo(80);
    for (const target of ['joes.example', 'joes.example:x', '@:80']) expect((await tunnel(outlet, target)).status, target).toBe(400);
    const asked = request({ host: '127.0.0.1', port: outlet, path: '/healthz' }).end();
    const [answer] = (await once(asked, 'response')) as [{ statusCode: number }];
    expect(answer.statusCode).toBe(400);
  });

  it('closes the way to the website when the browser goes', async () => {
    let left: Promise<unknown[]> | undefined;
    const site = createServer();
    site.on('connection', socket => (left = once(socket, 'close')));
    const port = await listening(site);
    const { socket } = await tunnel(await outletTo(port), `joes.example:${port}`);
    socket.destroy();
    await left;
    expect(left).toBeDefined();
  });
});
