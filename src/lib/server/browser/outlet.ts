import { lookup } from 'node:dns/promises';
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { BlockList, connect, isIP, type Socket, type TcpNetConnectOpts } from 'node:net';
import { pipeline } from 'node:stream';
import type { Logger } from 'pino';
import { neverOpened } from '../map/websites.js';

/** What the browser may reach through an outlet. */
export interface Reach {
  ports: readonly number[];
  /** Whether a host is never opened. */
  refuses: (host: string) => boolean;
  isPublic: (address: string) => boolean;
  addressesOf: (host: string) => Promise<string[]>;
}

/** How long a connection may stay silent before it is given up. */
const SILENT_MS = 30_000;
/** How long one of a website's addresses may take to answer before the next is tried. */
const ADDRESS_MS = 2_000;

/** The ranges that lead nowhere on the public internet, as the IANA lists them. Of IPv6, only 2000::/3 is public at all. */
const special = new BlockList();
for (const [net, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) special.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) special.addSubnet(net, prefix, 'ipv6');
const global = new BlockList();
global.addSubnet('2000::', 3, 'ipv6');

/** Whether an address is one of the public internet. */
export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return !special.check(address, 'ipv4');
  return version === 6 && global.check(address, 'ipv6') && !special.check(address, 'ipv6');
}

/** The public web, but for the hosts that are never opened. */
export const PUBLIC_WEB: Reach = {
  ports: [80, 443],
  refuses: neverOpened,
  isPublic: isPublicAddress,
  addressesOf: async host => (await lookup(host, { all: true })).map(({ address }) => address)
};

/** The browser asked for an address it may not reach. */
class Refused extends Error {}

/** How a connection to a website is made. */
type Way = TcpNetConnectOpts & { host: string };

/** Where a request goes: a host, as a name or an address, and a port. */
interface Target {
  host: string;
  port: number;
}

/** What `CONNECT host:port` or a plain request names, or null when that is no address. */
function targetOf(address: string): Target | null {
  const url = URL.parse(address);
  if (url === null || url.hostname === '') return null;
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 80) };
}

/** The addresses a host has. Throws a Refused for a name that is never opened, without looking it up. */
async function addressesFor({ refuses, addressesOf }: Reach, host: string): Promise<string[]> {
  if (isIP(host) !== 0) return [host];
  if (refuses(host)) throw new Refused('host');
  return addressesOf(host);
}

/** What the outlet's requests share. */
interface Exit {
  logger: Logger;
  reach: Reach;
}

/** Where to connect for a target: its public addresses, each tried in turn. The connection goes to those very addresses, so a name that leads elsewhere a moment later changes nothing. Throws a Refused when it may not be reached. */
async function wayTo(reach: Reach, { host, port }: Target): Promise<Way> {
  if (!reach.ports.includes(port)) throw new Refused('port');
  const addresses = (await addressesFor(reach, host)).filter(reach.isPublic);
  if (addresses.length === 0) throw new Refused('address');
  const known = addresses.map(address => ({ address, family: isIP(address) }));
  return { host, port, timeout: SILENT_MS, lookup: (_host, _options, done) => done(null, known), autoSelectFamily: true, autoSelectFamilyAttemptTimeout: ADDRESS_MS };
}

/** The status a request that got nowhere is answered with, after logging why. */
function statusOf(logger: Logger, target: Target, err: unknown): 403 | 502 {
  if (err instanceof Refused) {
    logger.info({ ...target, by: err.message }, 'Browser kept from an address');
    return 403;
  }
  logger.warn({ ...target, err }, 'A website could not be reached');
  return 502;
}

/** Joins the browser to a website until either goes. */
async function tunnel({ logger, reach }: Exit, target: Target, browser: Socket, head: Buffer): Promise<void> {
  let site: Socket | undefined;
  // Either end may break off at any time, which ends the other.
  browser.on('error', err => logger.debug({ ...target, err }, 'Browser broke a connection off'));
  browser.on('close', () => site?.destroy());
  try {
    const way = await wayTo(reach, target);
    if (browser.destroyed) return;
    const opened = connect(way);
    site = opened;
    await new Promise<void>((resolve, reject) => {
      opened.once('connect', resolve);
      opened.once('error', reject);
      opened.on('timeout', () => opened.destroy(new Error('The website fell silent')));
    });
    browser.write('HTTP/1.1 200 Connection established\r\n\r\n');
    opened.write(head);
    pipeline(browser, opened, browser, err => logger.debug({ ...target, err }, 'Connection to a website ended'));
  } catch (err) {
    browser.end(`HTTP/1.1 ${statusOf(logger, target, err)} Not reached\r\n\r\n`);
  }
}

/** Passes one plain request on to a website, and its answer back. One that gets nowhere is broken off. */
async function pass({ logger, reach }: Exit, target: Target, asked: IncomingMessage, answer: ServerResponse): Promise<void> {
  try {
    const way = await wayTo(reach, target);
    const { 'proxy-connection': _, ...headers } = asked.headers;
    const { pathname, search } = new URL(asked.url!);
    await new Promise<void>((resolve, reject) => {
      const onward = request({ ...way, method: asked.method, path: `${pathname}${search}`, headers }, back => {
        try {
          answer.writeHead(back.statusCode!, back.headers);
        } catch (err) {
          // A website may answer what cannot be passed on, such as a status there is none of.
          back.destroy();
          reject(err);
          return;
        }
        pipeline(back, answer, err => (err ? reject(err) : resolve()));
      });
      onward.on('timeout', () => onward.destroy(new Error('The website fell silent')));
      onward.on('error', reject);
      answer.on('close', () => onward.destroy());
      asked.pipe(onward);
    });
  } catch (err) {
    statusOf(logger, target, err);
    // An answer would pass for the website's own, so there is none.
    answer.destroy();
  }
}

/**
 * The browser's only way out: a proxy that lets it reach the public web as `reach` tells, and nothing else, such as the
 * database or another private address. The browser itself has no network.
 */
export function openOutlet(logger: Logger, reach: Reach): Server {
  const server = createServer((asked, answer) => {
    const target = targetOf(asked.url!);
    if (target === null) answer.writeHead(400).end();
    else void pass({ logger, reach }, target, asked, answer);
  });
  server.on('connect', (asked: IncomingMessage, browser: Socket, head: Buffer) => {
    const target = /:\d+$/.test(asked.url!) ? targetOf(`http://${asked.url!}/`) : null;
    if (target === null) browser.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    else void tunnel({ logger, reach }, target, browser, head);
  });
  return server;
}
