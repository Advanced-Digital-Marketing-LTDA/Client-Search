/** How many sales tasks a client got on a day, and why when they are fewer than it asks for. */
export function tasksText({ wanted, picked }: { wanted: number; picked: number }): string {
  const tasks = (count: number) => `${count} sales ${count === 1 ? 'task' : 'tasks'}`;
  if (picked >= wanted) return `${tasks(picked)}.`;
  return picked === 0 ? 'No sales tasks: its searches had no new find that scored high enough.' : `${picked} of ${tasks(wanted)}: its searches had no other new find that scored high enough.`;
}
