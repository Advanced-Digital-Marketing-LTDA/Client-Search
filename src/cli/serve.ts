import type { Server } from 'node:http';
import { logRefusedCrossSite } from '#lib/server/cross-site.js';
import { log } from '#lib/server/log.js';

// The web server built by adapter-node, next to this file once built. It starts listening as it loads; requests are
// only handled on a later turn of the event loop, after the listener below is in place.
const entry = new URL('../index.js', import.meta.url).href;
const { server } = (await import(/* @vite-ignore */ entry)) as { server: Server };
logRefusedCrossSite(server, log);
