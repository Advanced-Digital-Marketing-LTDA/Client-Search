import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logger } from 'pino';
import type { Photo } from '../browser/photo.js';
import { listenOn } from '../browser/sockets.js';
import { openStudio } from '../browser/studio.js';

/** A socket no other test uses. On Windows, where a server cannot listen on a file, it is a named pipe. */
export const newSocket = (): string => (process.platform === 'win32' ? String.raw`\\.\pipe\clientsearch-${randomUUID()}` : join(tmpdir(), `clientsearch-${randomUUID()}.sock`));

/** The browser the tests start: Playwright's own, unless the machine names another. */
export const TEST_BROWSER = { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH };

/** The start of a JPEG file, which is all that is checked of one. */
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

/** Answers in place of the browser's container, through its own service, with the photos `take` gives. Returns its socket and what closes it. */
export async function startStudio(logger: Logger, take: (url: string) => Promise<Photo>): Promise<{ socket: string; close: () => void }> {
  const socket = newSocket();
  const studio = openStudio(logger, take);
  await listenOn(logger, studio, socket);
  const close = () => {
    studio.close();
    studio.closeAllConnections();
  };
  return { socket, close };
}
