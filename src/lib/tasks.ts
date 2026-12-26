import type { Platform } from './search/communities.js';

/** How many sales tasks, in words. */
export const salesTasks = (count: number) => `${count} sales ${count === 1 ? 'task' : 'tasks'}`;

/** How many sales tasks a client got on a day, and that no other find was there when they are fewer than it asks for. */
export function tasksText({ wanted, picked }: { wanted: number; picked: number }): string {
  if (picked >= wanted) return `${salesTasks(picked)}.`;
  return picked === 0 ? 'No sales tasks: there was no find to pick.' : `${picked} of ${salesTasks(wanted)}: there was no other find to pick.`;
}

/** The names of a client's searches, with those that are paused, which bring it no tasks. */
export const searchNames = (searches: readonly { name: string; paused: boolean }[]) => new Intl.ListFormat('en').format(searches.map(({ name, paused }) => (paused ? `${name} (paused)` : name)));

/** How many ordinary interactions go before the next sales reply on a platform. */
export interface OrdinaryFirst extends Platform {
  left: number;
}

/** Where a platform's user takes part, in words: in a subreddit, or on a site. */
export const whereText = ({ key, name }: Platform) => `${key.includes('/') ? 'in' : 'on'} ${name}`;

/** How far its user is with the ordinary interactions that go before a sales reply on a platform. */
export const progressText = ({ platform, ratio, ordinary }: { platform: Platform; ratio: number; ordinary: number }) => `${ordinary.toLocaleString('en')} of ${ratio} ordinary interactions done ${whereText(platform)}`;

/** The line of a message that says what goes before a client's tasks in stealth mode; no line when nothing does. */
export function ordinaryLines(first: readonly OrdinaryFirst[]): string[] {
  const sum = first.reduce((total, { left }) => total + left, 0);
  const interactions = `${sum.toLocaleString('en')} ordinary ${sum === 1 ? 'interaction' : 'interactions'}`;
  if (first.length === 0) return [];
  if (first.length === 1) return [`Stealth mode: do ${interactions} ${whereText(first[0]!)} before your next sales reply there.`];
  return [`Stealth mode: do ${interactions} across ${first.length} communities first. That opens one sales reply in each.`];
}
