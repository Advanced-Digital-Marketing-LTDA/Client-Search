import { ACTION_NAMES } from './finds.js';
import type { DoneCount, Report, ReportedAction } from './server/reports.js';

/** The day, kind, site and group of something done, in one line. */
export const actionFacts = ({ day, type, site, community }: ReportedAction) => [new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }), ACTION_NAMES[type], site, community].filter(Boolean).join(' · ');

const counted = (count: number, one: string, more: string) => `${count.toLocaleString('en')} ${count === 1 ? one : more}`;
export const salesText = (count: number) => counted(count, 'sales action', 'sales actions');
export const ordinaryDoneText = (count: number) => counted(count, 'ordinary interaction', 'ordinary interactions');

/** How many things were done, in words. */
export const doneText = ({ sales, ordinary }: DoneCount) => [...(sales > 0 || ordinary === 0 ? [salesText(sales)] : []), ...(ordinary > 0 ? [ordinaryDoneText(ordinary)] : [])].join(' and ');

/** What was done in a community, against what goes before each sales reply there. */
export function communityText({ name, ratio, ...done }: Report['communities'][number]): string {
  const goal = ratio === null ? '' : `. Goal: ${ratio} to 1`;
  return `${name}: ${ordinaryDoneText(done.ordinary)}, ${salesText(done.sales)}${goal}`;
}

/** The sections of a report that hold something, sales first. */
export const sectionsOf = (actions: readonly ReportedAction[]) =>
  [
    { title: salesText, actions: actions.filter(({ sales }) => sales) },
    { title: ordinaryDoneText, actions: actions.filter(({ sales }) => !sales) }
  ]
    .filter(section => section.actions.length > 0)
    .map(section => ({ title: section.title(section.actions.length), actions: section.actions }));
