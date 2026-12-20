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

## Retention sweep

`npm run retention` deletes what has outlived its purpose and logs how many rows it removed:

- sessions, sign-in links and passkey challenges once they expire;
- the access log and the security log once they are 6 months old, as the Marco Civil da Internet (art. 15) requires;
- each workspace's unsaved copy of a find 90 days after the find was first found, and the find itself once no workspace holds it. A saved find is never deleted by the sweep. A deleted find's URL hash goes to `expired_finds`, so the same post is never found again.

It connects with `DATABASE_URL` and is safe to run again at any time. In Coolify, open the app, select **Scheduled Tasks**, then **+ Add**. Name it `Retention sweep`, set the command to `npm run retention` and the frequency to `0 3 * * *` (daily at 03:00 in the server's timezone), and select **Add task**. A sweep that fails exits with an error, so Coolify marks the run as failed under **Recent executions**.

## Removal list and incident register

The public pages `/removal` (English) and `/pt/remocao` (Portuguese) let anyone, without an account, ask to remove a post by its link or keep a handle's posts out. The request waits in `removals` with what was typed, and the inbox hides the post from then on. An admin reviews it at `/admin/removals`. Confirming deletes the link's find from every workspace, saved copies included, and keeps only a SHA-256 hash of the link or handle. Rejecting takes the request off the list. Check the page regularly.

Admins (`ADMIN_EMAILS`) record security incidents at `/admin/incidents`, with the facts an ANPD notice needs, the decision to report or not and its reason. The page shows when the notice (3 business days) and the full report (20 business days) are due; it skips weekends only, so check for holidays.
