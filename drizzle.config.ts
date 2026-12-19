import { defineConfig } from 'drizzle-kit';

/** Used only by `npm run db:generate`, which writes SQL migrations from the schema; it never connects to a database. */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/lib/server/db/schema.ts',
  out: './drizzle'
});
