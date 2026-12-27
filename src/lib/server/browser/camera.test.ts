import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fc from 'fast-check';
import type { LaunchOptions } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_BROWSER } from '../testing/browser.js';
import { captureLogs } from '../testing/log-capture.js';
import { phoneClip, photograph } from './camera.js';
import { openOutlet } from './outlet.js';
import { VIEWS } from './photo.js';

/** The websites these tests open, by their path, on this machine. */
const pages: Record<string, (answer: ServerResponse) => void> = {
  '/': answer => answer.end('<meta name="viewport" content="width=device-width"><h1>Joe’s</h1>'),
  '/old': answer => answer.end('<table width="980"><tr><td>Joe’s</td></tr></table>'),
  '/long': answer => answer.end('<meta name="viewport" content="width=device-width"><div style="height:9000px">Joe’s</div>'),
  '/gone': answer => answer.writeHead(404).end('gone'),
  '/broken': answer => answer.writeHead(503).end('down'),
  '/keep-out': answer => answer.writeHead(403).end('Are you a robot?'),
  '/moved': answer => answer.writeHead(302, { location: 'http://refused.example/joes' }).end(),
  '/sends-on': answer => answer.end('<script>location.href = "http://refused.example/joes"</script>'),
  '/busy': answer => answer.end('<p>Joe’s</p><script>setTimeout(() => { for (;;) {} }, 100)</script>'),
  '/menu.pdf': answer => answer.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF-1.4'),
  '/blank': answer => answer.end('<script>location.href = "about:blank"</script>'),
  '/blob': answer => answer.end('<script>location.href = URL.createObjectURL(new Blob(["Joe’s"], { type: "text/html" }))</script>'),
  '/frames': answer => answer.end('<iframe src="http://refused.example/joes"></iframe><script>setTimeout(() => { for (;;) {} }, 500)</script>'),
  '/greedy': answer => answer.end('<script>setTimeout(() => { const kept = []; for (;;) kept.push(Array.from({ length: 100_000 }, () => ({}))); }, 100)</script>'),
  '/never': answer => {
    answer.write('<p>Joe’s</p>');
  }
};
const served = new Map(Object.entries(pages));
const asked: string[] = [];
let site: Server;
let outlet: Server;
const logs = captureLogs();
const { logger } = logs;
beforeAll(async () => {
  site = createServer((request, answer) => {
    asked.push(request.url!);
    answer.setHeader('content-type', 'text/html; charset=utf-8');
    const page = served.get(request.url!);
    if (page) page(answer);
    else answer.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  await once(site, 'listening');
  outlet = openOutlet(logger, { ports: [port()], refuses: host => host === 'refused.example', isPublic: () => true, addressesOf: async () => ['127.0.0.1'] }).listen(0, '127.0.0.1');
  await once(outlet, 'listening');
});
afterAll(() => {
  for (const server of [site, outlet]) {
    server.closeAllConnections();
    server.close();
  }
});
const port = () => (site.address() as AddressInfo).port;
const at = (path: string) => `http://joes.example:${port()}${path}`;
const WAITS = { answer: 5_000, load: 1_000, settle: 300, all: 20_000 };
const take = (path: string, waits = WAITS, launch: LaunchOptions = TEST_BROWSER) => photograph(logger, { proxy: `http://127.0.0.1:${(outlet.address() as AddressInfo).port}`, launch, waits }, at(path));

/** How wide and high a JPEG file is, from its frame header. */
function sizeOf(file: Buffer): { width: number; height: number } {
  for (let from = 2; ; from += 2 + file.readUInt16BE(from + 2)) if (file[from + 1] === 0xc0 || file[from + 1] === 0xc2) return { height: file.readUInt16BE(from + 5), width: file.readUInt16BE(from + 7) };
}

describe('photographing a homepage', { timeout: 60_000 }, () => {
  it('opens it once and takes its top as a computer and as a phone shows it', async () => {
    const photo = await take('/long');
    if (!photo.shown) throw new Error('Not shown');
    expect(photo.url).toBe(at('/long'));
    expect(sizeOf(photo.desktop)).toEqual(VIEWS.desktop);
    expect(sizeOf(photo.phone)).toEqual(VIEWS.phone);
    expect(asked.filter(path => path === '/long')).toHaveLength(1);
  });

  it('shows all the width of a page that is not made for phones, and no more than a short page holds', async () => {
    for (const path of ['/', '/old']) {
      const photo = await take(path);
      if (!photo.shown) throw new Error('Not shown');
      expect(sizeOf(photo.phone), path).toEqual({ width: 390, height: 844 });
      expect(sizeOf(photo.desktop), path).toEqual({ width: 1280, height: 800 });
    }
  });

  it('takes no picture of one that is gone or broken, but does of one that keeps browsers out', async () => {
    expect(await take('/gone')).toEqual({ shown: false, url: at('/gone') });
    expect(await take('/broken')).toEqual({ shown: false, url: at('/broken') });
    expect(await take('/keep-out')).toMatchObject({ shown: true });
  });

  it('takes no picture of what is no page, and says which address it was at', async () => {
    for (const path of ['/menu.pdf', '/blank', '/blob']) expect(await take(path), path).toEqual({ shown: false, url: at(path) });
  });

  it('gives up on one that crashes', async () => {
    const launch = { ...TEST_BROWSER, args: ['--js-flags=--max-old-space-size=30'] };
    expect(await take('/greedy', { ...WAITS, settle: 15_000, all: 19_000 }, launch)).toEqual({ shown: false, url: at('/greedy') });
    expect(logs.lines()).toContainEqual(expect.objectContaining({ level: 40, msg: 'Homepage not photographed: it crashed or kept the browser busy for too long' }));
  });

  it('tells where one leads that the outlet keeps it from', async () => {
    expect(await take('/moved')).toEqual({ shown: false, url: 'http://refused.example/joes' });
    expect(await take('/sends-on')).toEqual({ shown: false, url: 'http://refused.example/joes' });
  });

  it('gives up on one that keeps the browser busy, and takes one that never finishes loading as far as it got', async () => {
    expect(await take('/busy', { ...WAITS, all: 3_000 })).toEqual({ shown: false, url: at('/busy') });
    expect(await take('/frames', { ...WAITS, all: 3_000 })).toEqual({ shown: false, url: at('/frames') });
    expect(await take('/never')).toMatchObject({ shown: true });
  });

  it('fails when there is no browser to start', async () => {
    await expect(photograph(logger, { proxy: 'http://127.0.0.1:1', launch: { executablePath: '/nowhere' } }, at('/'))).rejects.toThrow('nowhere');
  });
});

describe('the part of a page a phone shows', () => {
  it('is as wide as the page and makes a picture of the same size, however wide it lays itself out', async () => {
    await fc.assert(fc.property(fc.integer({ min: 390, max: 3_000 }), fc.integer({ min: 1, max: 50_000 }), (laidOut, high) => {
      const { x, y, width, height, scale } = phoneClip(laidOut, high);
      expect([x, y, width]).toEqual([0, 0, laidOut]);
      expect(width * scale).toBeCloseTo(VIEWS.phone.width);
      expect(height * scale).toBeGreaterThan(843.9);
      expect(height * scale).toBeLessThan(VIEWS.phone.height + 0.1);
      if (high * scale > 844 && high * scale < VIEWS.phone.height) expect(height).toBeCloseTo(high);
    }));
  });
});
