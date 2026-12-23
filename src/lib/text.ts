/** A text cut between characters, never inside one, when it is longer than `longest` of them. */
export function shortened(text: string, longest: number): string {
  const characters = Array.from(text);
  return characters.length > longest ? `${characters.slice(0, longest - 1).join('')}…` : text;
}

/** A number as people read it, such as 1,500. */
export const count = (value: number): string => value.toLocaleString('en');
