import type { Business } from '../business.js';
import { withoutContacts, type ContactFree } from './strip.js';

const optional = (text: string | null) => (text === null ? null : withoutContacts(text));

/** The parts of a business profile a task may ask for, with contact details taken out. Its links are never shared, only whether it has any. */
const parts = {
  industry: ({ industry }: Business) => withoutContacts(industry),
  services: ({ services }: Business) => withoutContacts(services),
  rates: ({ rates }: Business) => optional(rates),
  area: ({ area }: Business) => optional(area),
  hasPastWork: ({ portfolio }: Business) => portfolio.length > 0
};

/** What a task needs of a business profile, as it may go to Claude, or null when the workspace has none. */
export function sharedBusiness(business: Business | null, needed: readonly (keyof typeof parts)[]): Record<string, ContactFree | boolean | null> | null {
  return business === null ? null : Object.fromEntries(needed.map(part => [part, parts[part](business)]));
}
