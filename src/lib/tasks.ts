/** How many sales tasks a client got on a day, and why when they are fewer than it asks for. */
export function tasksText({ wanted, picked }: { wanted: number; picked: number }): string {
  const tasks = (count: number) => `${count} sales ${count === 1 ? 'task' : 'tasks'}`;
  if (picked >= wanted) return `${tasks(picked)}.`;
  return picked === 0 ? 'No sales tasks: its searches had no new find to pick.' : `${picked} of ${tasks(wanted)}: its searches had no other new find to pick.`;
}

/** The names of a client's searches, with those that are paused, which bring it no tasks. */
export const searchNames = (searches: readonly { name: string; paused: boolean }[]) => new Intl.ListFormat('en').format(searches.map(({ name, paused }) => (paused ? `${name} (paused)` : name)));

/** How many ordinary interactions go before the next sales reply in a community. */
export interface OrdinaryFirst {
  name: string;
  left: number;
}
/** The line of a message that says what goes before a client's tasks in stealth mode; no line when nothing does. */
export function ordinaryLines(first: readonly OrdinaryFirst[]): string[] {
  const sum = first.reduce((total, { left }) => total + left, 0);
  const interactions = `${sum.toLocaleString('en')} ordinary ${sum === 1 ? 'interaction' : 'interactions'}`;
  if (first.length === 0) return [];
  if (first.length === 1) return [`Stealth mode: do ${interactions} in ${first[0]!.name} before your next sales reply there.`];
  return [`Stealth mode: do ${interactions} across ${first.length} communities first. That opens one sales reply in each.`];
}
