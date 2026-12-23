/** How many sales tasks, in words. */
export const salesTasks = (count: number) => `${count} sales ${count === 1 ? 'task' : 'tasks'}`;

/** How many sales tasks a client got on a day, and that no other find was there when they are fewer than it asks for. */
export function tasksText({ wanted, picked }: { wanted: number; picked: number }): string {
  if (picked >= wanted) return `${salesTasks(picked)}.`;
  return picked === 0 ? 'No sales tasks: there was no find to pick.' : `${picked} of ${salesTasks(wanted)}: there was no other find to pick.`;
}

/** The names of a client's searches, with those that are paused, which bring it no tasks. */
export const searchNames = (searches: readonly { name: string; paused: boolean }[]) => new Intl.ListFormat('en').format(searches.map(({ name, paused }) => (paused ? `${name} (paused)` : name)));
