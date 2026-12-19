import type pg from 'pg';

/** Resolves when the database answers a query; rejects with the driver's error otherwise. */
export async function checkDatabase(pool: pg.Pool): Promise<void> {
  // Stryker disable next-line StringLiteral: an empty query also needs a database that answers, so that mutant is equivalent.
  await pool.query('select 1');
}
