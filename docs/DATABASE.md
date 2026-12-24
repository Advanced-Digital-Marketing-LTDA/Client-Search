# Database

ClientSearch uses one Postgres database in Coolify, reachable only on Coolify's internal network, with two roles:

- **Owner** (`MIGRATION_DATABASE_URL`) owns the schema and runs migrations.
- **App** (`DATABASE_URL`) is what the web server and worker use. It can read, insert, update and delete rows, and nothing else: it can't create, alter, drop or empty tables, and it can't read the migration history.

Every connection uses TLS with the server's certificate checked (`sslmode=verify-full`).

## Setup in Coolify

The **Set up Coolify** workflow makes the database, both roles and the tables: [DEPLOYMENT.md](DEPLOYMENT.md#2-database-and-worker) says how to run it. The database gets a certificate of its own, which only the web server and the worker trust. It lasts ten years and is kept in the database's data folder, as `server.crt` and `server.key`.

### A database made by hand

A [restore](DEPLOYMENT.md#6-restore) needs a new database:

1. Create a PostgreSQL database, version 15 or later, in the same project as the app. Leave **Make it publicly available** off.
2. Stop it, open **General**, set **SSL** to **Enabled** with mode `verify-full`, save and start it again ([Coolify: Database SSL](https://coolify.io/docs/databases/ssl)).
3. What connects to it needs `/data/coolify/ssl/coolify-ca.crt` from the server at `/etc/ssl/certs/coolify-ca.crt`, read-only. In an application, mount it under **Persistent Storage**.
4. Copy the database's **Internal URL**. Build three URLs from it, each ending in `?sslmode=verify-full&sslrootcert=/etc/ssl/certs/coolify-ca.crt`:
   - `DATABASE_SETUP_URL`: the Internal URL as it is (the superuser), with database `postgres`.
   - `MIGRATION_DATABASE_URL`: role `clientsearch_owner`, a new random password of at least 24 letters and digits (for example `openssl rand -hex 32`), database `clientsearch`.
   - `DATABASE_URL`: role `clientsearch_app`, another such password, database `clientsearch`.

`npm run db:setup` creates both roles and the database and sets every privilege. It sends role passwords to Postgres only as SCRAM-SHA-256 verifiers, so they never appear in Postgres's own logs; it is safe to run again, and a rerun also sets the roles' passwords to the ones in the URLs.

The web server refuses to start if `DATABASE_URL` is missing, uses another TLS mode, or the database does not answer. `/healthz` returns 503 and logs the error whenever the database stops answering.

## Migrations

The web server and the worker each apply them before they start. A lock lets one process migrate at a time; another waits up to a minute for it, and then fails.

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
