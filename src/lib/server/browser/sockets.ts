import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import type { Server as HttpServer } from 'node:http';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { join } from 'node:path';
import { pipeline } from 'node:stream';
import type { Logger } from 'pino';
import type { Photo } from './photo.js';

/** The sockets the worker and the browser's container meet at, in the folder they share: the way out for the browser, and the camera for the worker. */
export const socketsIn = (folder: string) => ({ outlet: join(folder, 'outlet.sock'), camera: join(folder, 'camera.sock') });

/** Starts a server on a socket, in place of the one a process that stopped left there. */
export async function listenOn(logger: Logger, server: HttpServer, path: string): Promise<void> {
  await rm(path, { force: true });
  server.listen(path);
  await once(server, 'listening');
  logger.info({ path }, 'Listening on a socket');
}

/** Runs a server on a socket until `stop` aborts, then breaks off what is left of its connections. Throws when the server fails. */
export async function serveUntil(logger: Logger, server: HttpServer, path: string, stop: AbortSignal): Promise<void> {
  await listenOn(logger, server, path);
  const closed = once(server, 'close');
  const close = () => {
    server.close();
    server.closeAllConnections();
  };
  stop.addEventListener('abort', close);
  // It may have been told to stop while it was starting.
  if (stop.aborted) close();
  await closed;
  logger.info({ path }, 'Socket closed');
}

/** Throws when nothing listens on a socket. */
async function reach(path: string): Promise<void> {
  const socket = connect(path);
  await once(socket, 'connect');
  socket.destroy();
}

/** Takes photos as `take` does, and throws when one shows nothing while the outlet is gone, which says nothing about the homepage. */
export const throughOutlet = (path: string, take: (url: string) => Promise<Photo>) => async (url: string): Promise<Photo> => {
  const photo = await take(url);
  if (!photo.shown) await reach(path);
  return photo;
};

/** A door on this machine to a socket, since a browser takes no socket as its proxy. Returns the server with its address. */
export async function openDoor(logger: Logger, path: string): Promise<{ address: string; door: Server }> {
  const door = createServer(inside => {
    const outside = connect(path);
    // Both ends are gone after this, whichever broke off.
    pipeline(inside, outside, inside, err => {
      // The browser drops its connections once a photo is taken.
      if (err) logger[err.code === 'ERR_STREAM_PREMATURE_CLOSE' ? 'debug' : 'warn']({ err, path }, 'A connection to the outlet broke off');
    });
  });
  door.listen(0, '127.0.0.1');
  await once(door, 'listening');
  return { address: `http://127.0.0.1:${(door.address() as AddressInfo).port}`, door };
}
