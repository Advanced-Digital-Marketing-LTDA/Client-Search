import { ACTION_NAMES } from './finds.js';
import type { ReportedAction } from './server/reports.js';

/** The day, kind, site and group of something done, in one line. */
export const actionFacts = ({ day, type, site, community }: ReportedAction) => [new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }), ACTION_NAMES[type], site, community].filter(Boolean).join(' · ');

/** How many things were done, in words. */
export const actionsText = (count: number) => `${count.toLocaleString('en')} sales ${count === 1 ? 'action' : 'actions'}`;
