import type { AlertSettings } from '../alerts/email.js';
import { createMailer } from '../mail/mailer.js';
import { ORIGIN } from './auth.js';
import { captureLogs } from './log-capture.js';

/** Email settings for tests of jobs that send none: nothing answers at its mail server, so an email fails. */
export const NO_EMAILS: AlertSettings = { mailer: createMailer('smtp://127.0.0.1:1', 'ClientSearch <alerts@clientsearch.example>', captureLogs().logger), origin: ORIGIN };
