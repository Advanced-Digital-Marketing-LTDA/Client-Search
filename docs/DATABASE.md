# Database

ClientSearch uses one Postgres database in Coolify, reachable only on Coolify's internal network, with two roles:

- **Owner** (`MIGRATION_DATABASE_URL`) owns the schema and runs migrations.
- **App** (`DATABASE_URL`) is what the web server and worker use. It can read, insert, update and delete rows, and nothing else: it can't create, alter, drop or empty tables, and it can't read the migration history.

Every connection uses TLS with the server's certificate checked against Coolify's CA (`sslmode=verify-full`).

## Setup in Coolify

[DEPLOYMENT.md](DEPLOYMENT.md#1-database) says how to add the database and connect the app. The `setup` service of [`compose.yaml`](../compose.yaml) runs `db:setup` and `db:migrate` before each version starts.

## Connection URLs

`compose.yaml` builds the three URLs itself. What connects without it, such as a [restore](DEPLOYMENT.md#6-restore), needs them written out, each ending in `?sslmode=verify-full&sslrootcert=/etc/ssl/certs/coolify-ca.crt`, and the server's `/data/coolify/ssl/coolify-ca.crt` mounted read-only at that path:

- `DATABASE_SETUP_URL`: the database's Internal URL as it is (the superuser), with database `postgres`.
- `MIGRATION_DATABASE_URL`: role `clientsearch_owner`, a random password of at least 24 letters and digits (for example `openssl rand -hex 32`), database `clientsearch`.
- `DATABASE_URL`: role `clientsearch_app`, another such password, database `clientsearch`.

`npm run db:setup` creates both roles and the database and sets every privilege. It sends role passwords to Postgres only as SCRAM-SHA-256 verifiers, so they never appear in Postgres's own logs; it is safe to run again, and a rerun also sets the roles' passwords to the ones in the URLs.

The web server refuses to start if `DATABASE_URL` is missing, uses another TLS mode, or the database does not answer. `/healthz` returns 503 and logs the error whenever the database stops answering.

## Migrations

In Coolify the `setup` service applies them before the web server and the worker start. A lock lets one process migrate at a time; another waits up to a minute for it, and then fails.

Migrations live in `drizzle/` and are generated from `src/lib/server/db/schema.ts` with `npm run db:generate -- --name <what_it_does>`. A migration is never edited, renamed or deleted once it exists; a correction is a new migration. `npm run db:migrate` fails and names any migration in the folder that the database has not applied as it is written now, such as one edited later or dated before the newest one applied.

Backups, their encryption and the restore drill are in [DEPLOYMENT.md](DEPLOYMENT.md#5-backups).

## Retention sweep

`npm run retention` deletes what has outlived its purpose and logs how many rows it removed:

- sessions, with the notifications of their device, sign-in links and passkey challenges once they expire;
- rate-limit counters a day after their window opened;
- the access log and the security log once they are 6 months old, as the Marco Civil da Internet (art. 15) requires;
- each workspace's copy of a find that it neither saved nor marked done, 90 days after the find was first found, and the find itself once no workspace holds it. A find saved or marked done is never deleted by the sweep. A deleted find's URL hash goes to `expired_finds`, so the same post is never found again;
- each ordinary post nobody marked done, 90 days after it was found. Its URL hash goes to `expired_finds` too;
- the URL hash of each post Claude gave no usable score for (`declined_posts`), after 30 days;
- the record of each email or notification of new finds once none of its finds are left;
- each business no workspace has, once map or Instagram search read it, or a user typed it in, over 60 days ago;
- each job opening not marked contacted, 90 days after a search last found it;
- what a check found of a website, with its pictures, once no business has that website and the check is over 60 days old;
- queue jobs 30 days after they finished, and the heartbeats of workers silent for a day.

It connects with `DATABASE_URL` and is safe to run again at any time. The worker runs it once a day on its own (see [WORKER.md](WORKER.md)), so no scheduled task is needed in Coolify; `npm run retention` runs it once by hand, or `node build/cli/retention.js` in the container, which has no npm. A sweep that fails is logged at `error` level and retried like any other job.

## Incident register

Admins (`ADMIN_EMAILS`) record security incidents at `/admin/incidents`, with the facts an ANPD notice needs, the decision to report or not and its reason. The page shows when the notice (3 business days) and the full report (20 business days) are due; it skips weekends only, so check for holidays.
