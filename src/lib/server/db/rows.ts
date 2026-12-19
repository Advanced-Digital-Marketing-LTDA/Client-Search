/** The one row a statement must return, such as an insert's RETURNING or a count; throws, naming the statement, if it is missing. */
export function single<T>(rows: readonly T[], statement: string): T {
  const [row] = rows;
  if (row === undefined) throw new Error(`${statement} returned no row`);
  return row;
}
