import type { RatedExample } from '../server/ai/score.js';

type Marked = Pick<RatedExample, 'title' | 'summary'>;

const of = (find: Marked) => (mark: RatedExample) => mark.title === find.title && mark.summary === find.summary;

/** How a find is marked, or undefined when it is not. */
export const markOf = (marks: readonly RatedExample[], find: Marked): boolean | undefined => marks.find(of(find))?.relevant;

/** The marks with this find's in front, in place of an earlier one of its own. Past `most`, the oldest go. */
export function withMark(marks: readonly RatedExample[], { title, summary }: Marked, relevant: boolean, most: number): RatedExample[] {
  const mark = { title, summary, relevant };
  return [mark, ...marks.filter(each => !of(mark)(each))].slice(0, most);
}
