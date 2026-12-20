import type { RequestEvent } from '@sveltejs/kit';
import { appServices } from './app.js';
import type { CompanyDetails } from './company.js';
import { LEGAL_VERSION } from './legal.js';

/** How each page says a company detail is not filled in yet, in its own language. */
export const NOT_FILLED_IN = { en: '[not filled in yet]', pt: '[ainda não preenchido]' } as const;

/** Each company detail as the page shows it, with the page's note in place of one not filled in yet. */
export function shownDetails(details: CompanyDetails, language: keyof typeof NOT_FILLED_IN): Record<keyof CompanyDetails, string> {
  return Object.fromEntries(Object.entries(details).map(([key, value]) => [key, value ?? NOT_FILLED_IN[language]])) as Record<keyof CompanyDetails, string>;
}

/** What the privacy and terms pages show: who runs this copy of ClientSearch, where to write, and the version in force. */
export function legalPage(event: Pick<RequestEvent, 'locals'>, language: keyof typeof NOT_FILLED_IN) {
  const { details, missing } = appServices().legal;
  event.locals.log.debug({ version: LEGAL_VERSION, language, missing }, 'Legal page served');
  return { legal: shownDetails(details, language), privacyEmail: details.privacyEmail, version: LEGAL_VERSION };
}
