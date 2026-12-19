/** The one row a statement must return, such as an insert's RETURNING or a count; throws if it is missing, and the stack names the statement. */
export function single<T>(rows: readonly T[]): T {
  const [row] = rows;
  if (row === undefined) throw new Error('A statement that must return a row returned none');
  return row;
}
