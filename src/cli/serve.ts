import { startServer } from '#lib/server/cross-site.js';
import { log } from '#lib/server/log.js';

// The web server adapter-node builds, next to this file's folder once built.
await startServer(new URL('../index.js', import.meta.url).href, log);
