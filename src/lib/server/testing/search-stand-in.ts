import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SearchEndpoints } from '../search/adapter.js';

export interface Received {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: string;
  /** The body as it was sent, for one that is not text. */
  bytes: Buffer;
}

export interface Answer {
  status?: number;
  /** Sent as JSON unless it is a string, which is sent as it is. */
  body?: unknown;
  headers?: Record<string, string>;
  /** Milliseconds to wait before answering. */
  delayMs?: number;
  /** Holds the answer back until this settles, for a test that does something else meanwhile. */
  after?: Promise<void>;
  /** Sends the status and headers, then never finishes the body. */
  stallBody?: boolean;
  /** Sends the status and headers, then breaks the connection off within the body. */
  cutBody?: boolean;
}

export interface SearchStandIn {
  origin: string;
  /** Every provider's endpoint, and Gemini's redirect, on this server. */
  endpoints: SearchEndpoints;
  /** Queues the next answer for a path; each request takes the oldest queued one, and a path with none answers 404. */
  answer: (path: string, answer: Answer) => void;
  /** Answers each request to a path that has no answer queued with what `respond` makes of it. */
  respond: (path: string, respond: (request: Received) => Answer) => void;
  received: () => Received[];
  close: () => Promise<void>;
}

/**
 * A real HTTP server on this machine that answers each request with what a test queued for its path and keeps what it
 * received: the local stand-in for the search providers, for Claude and for browsers' push services, in tests. It listens on any free
 * port unless given one.
 */
export async function startSearchStandIn(port = 0): Promise<SearchStandIn> {
  const queued = new Map<string, Answer[]>();
  const responders = new Map<string, (request: Received) => Answer>();
  const received: Received[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://stand-in');
      const bytes = Buffer.concat(chunks);
      const arrived = { method: request.method ?? '', path: url.pathname, query: url.searchParams, headers: request.headers, body: bytes.toString('utf8'), bytes };
      received.push(arrived);
      const next = queued.get(url.pathname)?.shift() ?? responders.get(url.pathname)?.(arrived);
      if (!next) {
        response.writeHead(404, { 'content-type': 'text/plain' }).end(`nothing queued for ${url.pathname}`);
        return;
      }
      const text = typeof next.body === 'string' ? next.body : JSON.stringify(next.body ?? null);
      const send = () => {
        if (response.destroyed) return;
        response.writeHead(next.status ?? 200, { 'content-type': 'application/json', ...next.headers });
        if (next.stallBody) response.write(text.slice(0, 1));
        else if (next.cutBody) response.write(text.slice(0, 1), () => response.destroy());
        else response.end(text);
      };
      const sendLater = () => setTimeout(send, next.delayMs ?? 0);
      if (next.after) void next.after.finally(sendLater);
      else sendLater();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const at = (path: string) => `${origin}${path}`;
  return {
    origin,
    endpoints: {
      perplexity: at('/perplexity/search'),
      xai: at('/xai/v1/responses'),
      brightdata: at('/brightdata/request'),
      dataforseo: at('/dataforseo/v3/serp/google/organic/live/advanced'),
      gemini: at('/gemini/v1beta/models/gemini-3.8-flash:generateContent'),
      geminiRedirect: origin,
      parallel: at('/parallel/v1/search'),
      youcom: at('/youcom/v1/search'),
      brave: at('/brave/res/v1/web/search'),
      tavily: at('/tavily/search'),
      exa: at('/exa/search'),
      apify: at('/apify/v2/actors/'),
      googlemaps: origin,
      prismcrawl: at('/prismcrawl/v1/google/search'),
      openings: at('/prismcrawl/v1/google/jobs')
    },
    answer: (path, answer) => queued.set(path, [...(queued.get(path) ?? []), answer]),
    respond: (path, respond) => responders.set(path, respond),
    received: () => [...received],
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close(err => (err ? reject(err) : resolve()));
      })
  };
}
