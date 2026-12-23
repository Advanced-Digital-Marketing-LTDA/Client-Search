import type { Logger } from 'pino';
import type { Database, Queryable } from '../db/client.js';
import type { AskStripe } from './stripe.js';

/** What a step inside a transaction works with. */
export interface Books {
  db: Queryable;
  logger: Logger;
  now: Date;
}

/** What a step of billing works with: the database, Stripe, the log and the time it runs at. */
export interface Desk extends Books {
  db: Database;
  ask: AskStripe;
}
