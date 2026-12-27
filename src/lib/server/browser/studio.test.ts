import { createServer, request, type RequestListener, type Server } from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { JPEG, newSocket } from '../testing/browser.js';
import { captureLogs } from '../testing/log-capture.js';
import type { Photo } from './photo.js';
import { listenOn, openDoor, serveUntil, socketsIn, throughOutlet } from './sockets.js';
import { askForPhoto, MOST_BYTES, openStudio, PhotoFailed } from './studio.js';

const open: { close: () => unknown }[] = [];
afterEach(() => {
  for (const server of open.splice(0)) server.close();
});
const signal = new AbortController().signal;
const { logger } = captureLogs();

async function on(server: Server): Promise<string> {
  const socket = newSocket();
  await listenOn(logger, server, socket);
  open.push(server);
  return socket;
}
/** Something else that answers in the studio's place. */
const impostor = (answer: RequestListener) => on(createServer(answer));
async function status(socketPath: string, path: string, method = 'GET', body = ''): Promise<number | undefined> {
  const [answer] = (await once(request({ socketPath, path, method }).end(body), 'response')) as [{ statusCode?: number }];
  return answer.statusCode;
}

describe('asking for a photo', () => {
  it('gives the pictures of the address asked for, and where the browser ended', async () => {
    const taken: string[] = [];
    const studio = await on(openStudio(logger, async url => (taken.push(url), { shown: true, url: 'https://www.joes.example/', desktop: Buffer.concat([JPEG, Buffer.from('d')]), phone: Buffer.concat([JPEG, Buffer.from('p')]) })));
    expect(await askForPhoto(logger, studio, 'https://joes.example/', signal)).toEqual({ shown: true, url: 'https://www.joes.example/', desktop: Buffer.concat([JPEG, Buffer.from('d')]), phone: Buffer.concat([JPEG, Buffer.from('p')]) });
    expect(taken).toEqual(['https://joes.example/']);
  });

  it('tells of a homepage that did not open', async () => {
    const photo: Photo = { shown: false, url: 'https://joes.example/' };
    expect(await askForPhoto(logger, await on(openStudio(logger, async () => photo)), 'https://joes.example/', signal)).toEqual(photo);
  });

  it('fails when the browser does, with why in the logs of both', async () => {
    const logs = captureLogs();
    const studio = await on(openStudio(logs.logger, () => Promise.reject(new Error('no memory'))));
    await expect(askForPhoto(logs.logger, studio, 'https://joes.example/', signal)).rejects.toThrow(new PhotoFailed('The browser answered 500'));
    await expect(askForPhoto(logs.logger, newSocket(), 'https://joes.example/', signal)).rejects.not.toBeInstanceOf(PhotoFailed);
    expect(logs.lines()).toMatchObject([{ msg: 'Homepage not photographed: the browser failed', err: { message: 'no memory' } }, { msg: 'The browser gave no photo' }, { msg: 'The browser gave no photo' }]);
  });

  it('fails when nobody is there or the worker stops', async () => {
    await expect(askForPhoto(logger, newSocket(), 'https://joes.example/', signal)).rejects.toThrow();
    const silent = await impostor(() => {});
    const stop = new AbortController();
    const asked = askForPhoto(logger, silent, 'https://joes.example/', stop.signal);
    stop.abort();
    await expect(asked).rejects.toThrow('abort');
  });

  it('takes nothing but pictures and a web address from the browser', async () => {
    const good = { shown: true, url: 'https://joes.example/', desktop: JPEG.toString('base64'), phone: JPEG.toString('base64') };
    for (const bad of [{ ...good, desktop: Buffer.from('<script>').toString('base64') }, { ...good, phone: '?' }, { ...good, url: 'file:///etc/passwd' }, { ...good, more: 1 }, { shown: false }, 'x']) {
      const socket = await impostor((_asked, answer) => answer.end(JSON.stringify(bad)));
      await expect(askForPhoto(logger, socket, 'https://joes.example/', signal), JSON.stringify(bad)).rejects.toBeInstanceOf(PhotoFailed);
    }
    const endless = await impostor((_asked, answer) => answer.end(Buffer.alloc(MOST_BYTES + 1, ' ')));
    await expect(askForPhoto(logger, endless, 'https://joes.example/', signal)).rejects.toThrow(new PhotoFailed('The browser sent more than the pictures can take'));
  });
});

describe('the studio', () => {
  it('photographs only web addresses, and answers its health check', async () => {
    const taken: string[] = [];
    const studio = await on(openStudio(logger, async url => (taken.push(url), { shown: false, url })));
    for (const url of ['file:///etc/passwd', 'chrome://version', 'joes.example']) expect(await status(studio, '/photo', 'POST', JSON.stringify({ url })), url).toBe(500);
    expect(await status(studio, '/photo', 'POST', '{')).toBe(500);
    expect(taken).toEqual([]);
    expect(await status(studio, '/healthz')).toBe(200);
    expect(await status(studio, '/photo')).toBe(404);
    expect(await status(studio, '/other', 'POST')).toBe(404);
  });
});

describe('the sockets', () => {
  it.runIf(process.platform !== 'win32')('take the place of what a process that stopped left there', async () => {
    const path = newSocket();
    await writeFile(path, '');
    const server = createServer((_asked, answer) => answer.writeHead(204).end());
    open.push(server);
    await listenOn(logger, server, path);
    expect(await status(path, '/')).toBe(204);
    expect(existsSync(path)).toBe(true);
  });

  it('are two, in the folder that is shared', () => {
    const { outlet, camera } = socketsIn('shared');
    expect(new Set([outlet, camera]).size).toBe(2);
    expect([outlet, camera].every(path => path.startsWith('shared'))).toBe(true);
  });

  it('close with what is still open on them once told to stop, even before they start', async () => {
    const path = newSocket();
    const stop = new AbortController();
    const waiting: unknown[] = [];
    const server = createServer(asked => waiting.push(asked));
    const served = serveUntil(logger, server, path, stop.signal);
    await once(server, 'listening');
    const asked = status(path, '/');
    await once(server, 'request');
    stop.abort();
    await expect(asked).rejects.toThrow();
    await served;
    expect(server.listening).toBe(false);
    await serveUntil(logger, createServer(), newSocket(), stop.signal);
  });

  it('have a door for the browser, which closes with what is behind it', async () => {
    const behind = await impostor((asked, answer) => answer.writeHead(200, { 'content-type': 'text/plain' }).end(`behind ${asked.url}`));
    const { address, door } = await openDoor(logger, behind);
    open.push(door);
    expect(new URL(address).hostname).toBe('127.0.0.1');
    expect(await (await fetch(new URL('/x', address))).text()).toBe('behind /x');
    const logs = captureLogs();
    const nowhere = await openDoor(logs.logger, newSocket());
    open.push(nowhere.door);
    await expect(fetch(nowhere.address)).rejects.toThrow();
    expect(logs.lines()).toMatchObject([{ level: 40, msg: 'A connection to the outlet broke off' }]);
  });

  it('tell a homepage that did not open from an outlet that is gone', async () => {
    const outlet = newSocket();
    const closed: Photo = { shown: false, url: 'https://joes.example/' };
    const take = throughOutlet(outlet, async () => closed);
    await expect(take('https://joes.example/')).rejects.toThrow(outlet);
    const server = createServer();
    open.push(server);
    await listenOn(logger, server, outlet);
    expect(await take('https://joes.example/')).toEqual(closed);
  });

  it('take a browser that drops its connection for what it is after every photo', async () => {
    const logs = captureLogs();
    const behind = newSocket();
    const waiting = createServer(() => undefined);
    open.push(waiting);
    await listenOn(logger, waiting, behind);
    const { address, door } = await openDoor(logs.logger, behind);
    open.push(door);
    const browser = connect(Number(new URL(address).port), '127.0.0.1');
    await once(waiting, 'connection');
    browser.destroy();
    await expect.poll(() => logs.lines()).toMatchObject([{ level: 20, msg: 'A connection to the outlet broke off' }]);
  });
});
