import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { buffer } from 'node:stream/consumers';
import type { Logger } from 'pino';
import { z } from 'zod';
import { HEALTH_HEADERS } from '../health.js';
import { PHOTO_PATH, type Photo } from './photo.js';

/** The browser is there, but could not photograph this one homepage. */
export class PhotoFailed extends Error {}

/** The most an answer with the pictures may hold, in bytes. */
export const MOST_BYTES = 8_000_000;
/** How long an answer may take: longer than a photo ever does. */
const ANSWER_MS = 90_000;

const asking = z.strictObject({ url: z.url({ protocol: /^https?$/ }) });

/** A picture as it travels: base64 that is a JPEG file. */
const picture = z.base64().transform((text, context) => {
  const file = Buffer.from(text, 'base64');
  if (file.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return file;
  context.addIssue('is not a JPEG file');
  return z.NEVER;
});
const photoShape = z.discriminatedUnion('shown', [z.strictObject({ shown: z.literal(true), url: z.url({ protocol: /^https?$/ }), desktop: picture, phone: picture }), z.strictObject({ shown: z.literal(false), url: z.url() })]);

async function answerPhoto(logger: Logger, take: (url: string) => Promise<Photo>, asked: IncomingMessage, answer: ServerResponse): Promise<void> {
  try {
    const { url } = asking.parse(JSON.parse((await buffer(asked)).toString('utf8')));
    const photo = await take(url);
    const sent = photo.shown ? { ...photo, desktop: photo.desktop.toString('base64'), phone: photo.phone.toString('base64') } : photo;
    answer.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(sent));
  } catch (err) {
    logger.error({ err }, 'Homepage not photographed: the browser failed');
    answer.writeHead(500).end();
  }
}

/** Takes photos for the worker, and answers the container's health check. */
export function openStudio(logger: Logger, take: (url: string) => Promise<Photo>): Server {
  return createServer((asked, answer) => {
    if (asked.method === 'POST' && asked.url === PHOTO_PATH) void answerPhoto(logger, take, asked, answer);
    else if (asked.url === '/healthz') answer.writeHead(200, HEALTH_HEADERS).end('ok\n');
    else answer.writeHead(404, HEALTH_HEADERS).end('not found\n');
  });
}

/** The answer's body, given up once it holds more than `MOST_BYTES`: a website could have broken into what sends it. */
async function bodyOf(answer: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of answer as AsyncIterable<Buffer>) {
    bytes += part.length;
    if (bytes > MOST_BYTES) throw new PhotoFailed('The browser sent more than the pictures can take');
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

/** The photo an answer holds. Throws a PhotoFailed when it holds none. */
async function photoIn(answer: IncomingMessage): Promise<Photo> {
  if (answer.statusCode !== 200) {
    answer.resume();
    throw new PhotoFailed(`The browser answered ${answer.statusCode}`);
  }
  const body = await bodyOf(answer);
  try {
    return photoShape.parse(JSON.parse(body));
  } catch (err) {
    throw new PhotoFailed('The browser answered something else than a photo', { cause: err });
  }
}

/** Has the browser's container photograph a homepage. Throws, after logging, when it cannot be reached, or a PhotoFailed when it fails at this one. Neither says anything about the homepage. */
export async function askForPhoto(logger: Logger, socketPath: string, url: string, signal: AbortSignal): Promise<Photo> {
  try {
    const answer = await new Promise<IncomingMessage>((resolve, reject) => {
      const asked = request({ socketPath, path: PHOTO_PATH, method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.any([signal, AbortSignal.timeout(ANSWER_MS)]) }, resolve);
      asked.on('error', reject);
      asked.end(JSON.stringify({ url }));
    });
    const photo = await photoIn(answer);
    logger.debug({ shown: photo.shown }, 'Homepage photographed');
    return photo;
  } catch (err) {
    logger.error({ err }, 'The browser gave no photo');
    throw err;
  }
}
