import type { RequestEvent } from '@sveltejs/kit';
import { appServices } from './app.js';
import { LEGAL_VERSION } from './legal.js';

/** What the privacy and terms pages show: who runs this copy of ClientSearch, and the version in force. */
export function legalPage(event: Pick<RequestEvent, 'locals'>, language: 'en' | 'pt') {
  event.locals.log.debug({ version: LEGAL_VERSION, language }, 'Legal page served');
  return { legal: appServices().legal, version: LEGAL_VERSION };
}
