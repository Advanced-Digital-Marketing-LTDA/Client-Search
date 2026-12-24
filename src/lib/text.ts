/** A text cut between characters, never inside one, when it is longer than `longest` of them. */
export function shortened(text: string, longest: number): string {
  const characters = Array.from(text);
  return characters.length > longest ? `${characters.slice(0, longest - 1).join('')}…` : text;
}

/** A month such as 2026-12 as people read it. */
export const monthText = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** A date such as 2026-12-23 as people read it. */
export const dayText = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** A number as people read it, such as 1,500. */
export const count = (value: number): string => value.toLocaleString('en');
