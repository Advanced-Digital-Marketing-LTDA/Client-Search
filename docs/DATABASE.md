# Database

ClientSearch uses one Postgres database in Coolify, reachable only on Coolify's internal network, with two roles:

- **Owner** (`MIGRATION_DATABASE_URL`) owns the schema and runs migrations.
- **App** (`DATABASE_URL`) is what the web server and worker use. It can read, insert, update and delete rows, and nothing else: it can't create, alter, drop or empty tables, and it can't read the migration history.

Every connection uses TLS with the server's certificate checked against Coolify's CA (`sslmode=verify-full`).

## First setup in Coolify

1. Create a PostgreSQL database in the same project as the app. Leave **Make it publicly available** off.
2. Stop it, open **General**, set **SSL** to **Enabled** with mode `verify-full`, save and start it again ([Coolify: Database SSL](https://coolify.io/docs/databases/ssl)).
3. In the app's **Persistent Storage**, mount `/data/coolify/ssl/coolify-ca.crt` from the server to `/etc/ssl/certs/coolify-ca.crt`, read-only.
4. Copy the database's **Internal URL**. Build three URLs from it, each ending in `?sslmode=verify-full&sslrootcert=/etc/ssl/certs/coolify-ca.crt`:
   - `DATABASE_SETUP_URL`: the Internal URL as it is (the superuser), with database `postgres`.
   - `MIGRATION_DATABASE_URL`: role `clientsearch_owner`, a new random password of at least 24 letters and digits (for example `openssl rand -hex 32`), database `clientsearch`.
   - `DATABASE_URL`: role `clientsearch_app`, another such password, database `clientsearch`.
5. Set all three as the app's environment variables, set the app's **Pre-deployment command** to `npm run db:setup && npm run db:migrate`, and deploy. Setup creates both roles and the database and sets every privilege. It sends role passwords to Postgres only as SCRAM-SHA-256 verifiers, so they never appear in Postgres's own logs; it is safe to run again, and a rerun also sets the roles' passwords to the ones in the URLs.
6. Once the app is up, delete `DATABASE_SETUP_URL` and change the **Pre-deployment command** to `npm run db:migrate`, so every later deploy applies new migrations before the new version starts.

The web server refuses to start if `DATABASE_URL` is missing, uses another TLS mode, or the database does not answer. `/healthz` returns 503 and logs the error whenever the database stops answering.

## Migrations

Migrations live in `drizzle/` and are generated from `src/lib/server/db/schema.ts` with `npm run db:generate -- --name <what_it_does>`. A migration is never edited, renamed or deleted once it exists; a correction is a new migration.

Backups, encryption of backups and the restore drill are covered in the deploy guide.
