import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A socket no other test uses. On Windows, where a server cannot listen on a file, it is a named pipe. */
export const newSocket = (): string => (process.platform === 'win32' ? String.raw`\\.\pipe\clientsearch-${randomUUID()}` : join(tmpdir(), `clientsearch-${randomUUID()}.sock`));

/** The browser the tests start: Playwright's own, unless the machine names another. */
export const TEST_BROWSER = { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH };

/** The start of a JPEG file, which is all that is checked of one. */
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
