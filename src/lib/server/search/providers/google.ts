import type { Language } from '../../../search/languages.js';
import { DAY_MS, HOUR_MS, type Window, type WindowSupport } from '../window.js';

/** Google's own past-hour to past-year filter (tbs=qdr:…), which both SERP APIs pass through. Google takes no range here. */
export const GOOGLE_WINDOW: WindowSupport = {
  recency: [
    { value: 'qdr:h', ms: HOUR_MS },
    { value: 'qdr:d', ms: DAY_MS },
    { value: 'qdr:w', ms: 7 * DAY_MS },
    { value: 'qdr:m', ms: 28 * DAY_MS },
    { value: 'qdr:y', ms: 365 * DAY_MS }
  ],
  range: null
};

/** Google's code for each language. Portuguese is Brazil's. */
export const GOOGLE_LANGUAGE: Record<Language, string> = { en: 'en', es: 'es', pt: 'pt-BR' };

export function tbsOf(window: Window): string {
  if (window.kind !== 'recency') throw new Error('Google SERP calls take only a recency filter');
  return window.value;
}
