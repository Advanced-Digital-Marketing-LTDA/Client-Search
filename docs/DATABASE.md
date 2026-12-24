# Database

ClientSearch uses one Postgres database in Coolify, reachable only on Coolify's internal network, with two roles:

- **Owner** (`MIGRATION_DATABASE_URL`) owns the schema and runs migrations.
- **App** (`DATABASE_URL`) is what the web server and worker use. It can read, insert, update and delete rows, and nothing else: it can't create, alter, drop or empty tables, and it can't read the migration history.

Every connection uses TLS with the server's certificate checked against Coolify's CA (`sslmode=verify-full`).

## First setup in Coolify

1. Create a PostgreSQL database, version 15 or later, in the same project as the app. Leave **Make it publicly available** off.
2. Stop it, open **General**, set **SSL** to **Enabled** with mode `verify-full`, save and start it again ([Coolify: Database SSL](https://coolify.io/docs/databases/ssl)).
3. In the app's **Persistent Storage**, mount `/data/coolify/ssl/coolify-ca.crt` from the server to `/etc/ssl/certs/coolify-ca.crt`, read-only.
4. Copy the database's **Internal URL**. Build three URLs from it, each ending in `?sslmode=verify-full&sslrootcert=/etc/ssl/certs/coolify-ca.crt`:
   - `DATABASE_SETUP_URL`: the Internal URL as it is (the superuser), with database `postgres`.
   - `MIGRATION_DATABASE_URL`: role `clientsearch_owner`, a new random password of at least 24 letters and digits (for example `openssl rand -hex 32`), database `clientsearch`.
   - `DATABASE_URL`: role `clientsearch_app`, another such password, database `clientsearch`.
5. Set all three as the web server's environment variables and deploy it as [DEPLOYMENT.md](DEPLOYMENT.md#2-web-server) says, whose start command runs `db:setup` and `db:migrate` first. Setup creates both roles and the database and sets every privilege. It sends role passwords to Postgres only as SCRAM-SHA-256 verifiers, so they never appear in Postgres's own logs; it is safe to run again, and a rerun also sets the roles' passwords to the ones in the URLs.
6. Once the app is up, delete `DATABASE_SETUP_URL` and take the setup out of the start command, so every later version only applies its new migrations before it starts.

The web server refuses to start if `DATABASE_URL` is missing, uses another TLS mode, or the database does not answer. `/healthz` returns 503 and logs the error whenever the database stops answering.

## Migrations

Migrations live in `drizzle/` and are generated from `src/lib/server/db/schema.ts` with `npm run db:generate -- --name <what_it_does>`. A migration is never edited, renamed or deleted once it exists; a correction is a new migration. `npm run db:migrate` fails and names any migration in the folder that the database has not applied as it is written now, such as one edited later or dated before the newest one applied.

Backups, their encryption and the restore drill are in [DEPLOYMENT.md](DEPLOYMENT.md#5-backups).

## Retention sweep

`npm run retention` deletes what has outlived its purpose and logs how many rows it removed:

- sessions, with the notifications of their device, sign-in links and passkey challenges once they expire;
- rate-limit counters a day after their window opened;
- the access log and the security log once they are 6 months old, as the Marco Civil da Internet (art. 15) requires;
- each workspace's copy of a find that it neither saved nor marked done, 90 days after the find was first found, and the find itself once no workspace holds it. A find saved or marked done is never deleted by the sweep. A deleted find's URL hash goes to `expired_finds`, so the same post is never found again;
- each ordinary post nobody marked done, 90 days after it was found. Its URL hash goes to `expired_finds` too;
- the record of each email or notification of new finds once none of its finds are left;
- queue jobs 30 days after they finished, and the heartbeats of workers silent for a day.

It connects with `DATABASE_URL` and is safe to run again at any time. The worker runs it once a day on its own (see [WORKER.md](WORKER.md)), so no scheduled task is needed in Coolify; `npm run retention` runs it once by hand. A sweep that fails is logged at `error` level and retried like any other job.

## Incident register

Admins (`ADMIN_EMAILS`) record security incidents at `/admin/incidents`, with the facts an ANPD notice needs, the decision to report or not and its reason. The page shows when the notice (3 business days) and the full report (20 business days) are due; it skips weekends only, so check for holidays.
