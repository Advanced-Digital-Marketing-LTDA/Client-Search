import type { Logger } from 'pino';
import type { Session } from '#lib/server/auth/sessions.js';
import type { User } from '#lib/server/auth/users.js';

declare global {
  namespace App {
    interface Error {
      message: string;
      requestId: string;
    }
    interface Locals {
      requestId: string;
      log: Logger;
      /** Set by the auth hook when the request carries a live session cookie. */
      session?: Session;
      user?: User;
    }
  }
}

export {};
