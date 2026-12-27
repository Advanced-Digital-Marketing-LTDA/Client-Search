import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';

// Preloaded into the app under test, whose calls to Perplexity, Google Maps, PrismCrawl, Claude, Telegram and Stripe it sends to the suite's local stand-in, or only those to the origins in E2E_OUTSIDE_ONLY, which the worker has. The homepages of the suite's businesses are on the stand-in too.
const port = Number(process.env.E2E_OUTSIDE_PORT);
if (!Number.isInteger(port) || port <= 0) throw new Error('Set E2E_OUTSIDE_PORT to the port the suite’s stand-in for the outside services listens on, for example 2526');
const standIn = `http://127.0.0.1:${port}`;
const outside = new Map([
  ['https://api.perplexity.ai', '/perplexity'],
  ['https://places.googleapis.com', ''],
  ['https://api.prismcrawl.com', '/prismcrawl'],
  // The worker's calls come apart from the app's, so its searches of public feeds have no post scored.
  ['https://api.anthropic.com', process.env.E2E_OUTSIDE_ONLY === undefined ? '' : '/worker'],
  ['https://api.telegram.org', '/telegram'],
  ['https://api.stripe.com', '/stripe']
]);

const only = process.env.E2E_OUTSIDE_ONLY?.split(',') ?? [...outside.keys()];
if (!only.every(origin => outside.has(origin))) throw new Error(`E2E_OUTSIDE_ONLY must hold only ${[...outside.keys()].join(', ')}, with commas between`);

const send = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const path = only.includes(url.origin) ? outside.get(url.origin) : undefined;
  return path === undefined ? send(input, init) : send(new URL(`${path}${url.pathname}${url.search}`, standIn), init);
};

// The worker looks up where a homepage's name leads, which has to be a public address, and connects to it by that name. The suite's names get such an address, which is never connected to.
const isHomepage = host => typeof host === 'string' && host.endsWith('.homepages.example');
const { lookup } = dns;
dns.lookup = (host, options) => (isHomepage(host) ? Promise.resolve([{ address: '8.8.8.8', family: 4 }]) : lookup(host, options));
syncBuiltinESMExports();
const { connect } = Socket.prototype;
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (isHomepage(options?.host)) Object.assign(options, { host: '127.0.0.1', port });
  return connect.apply(this, args);
};
