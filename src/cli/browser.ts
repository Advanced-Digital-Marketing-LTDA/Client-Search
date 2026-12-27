import { photograph } from '#lib/server/browser/camera.js';
import { openDoor, serveUntil, socketsIn, throughOutlet } from '#lib/server/browser/sockets.js';
import { openStudio } from '#lib/server/browser/studio.js';
import { loadBrowserEnv } from '#lib/server/env.js';
import { createLogger, installProcessHandlers } from '#lib/server/log.js';
import { runCommand } from '#lib/server/cli.js';

const logger = createLogger('browser');
installProcessHandlers({ logger });
const stop = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    stop.abort();
  });
}
await runCommand(logger, 'browser', async () => {
  const sockets = socketsIn(loadBrowserEnv().BROWSER_SOCKETS);
  const { address, door } = await openDoor(logger, sockets.outlet);
  const studio = openStudio(logger, throughOutlet(sockets.outlet, url => photograph(logger, { proxy: address }, url)));
  await serveUntil(logger, studio, sockets.camera, stop.signal);
  door.close();
});
