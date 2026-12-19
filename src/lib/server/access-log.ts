import type { RequestEvent } from '@sveltejs/kit';
import type { Database } from './db/client.js';
import { accessLogs } from './db/schema.js';

/**
 * Records one use of the app by a signed-in user, as the Marco Civil da Internet (art. 15) requires: the time, the
 * caller's address, the method and the route, never the query or what the page showed. The retention sweep deletes it
 * after 6 months. Links to found posts are plain links, so opening one is never recorded (art. 16).
 */
export async function recordAccess(db: Database, event: Pick<RequestEvent, 'getClientAddress' | 'request' | 'route' | 'locals'>, userId: string): Promise<void> {
  const entry = { userId, ip: event.getClientAddress(), method: event.request.method, route: event.route.id };
  try {
    await db.insert(accessLogs).values(entry);
  } catch (err) {
    event.locals.log.error({ err, userId, method: entry.method, route: entry.route }, 'Access log write failed');
    throw err;
  }
  event.locals.log.debug({ userId, method: entry.method, route: entry.route }, 'Access recorded');
}
