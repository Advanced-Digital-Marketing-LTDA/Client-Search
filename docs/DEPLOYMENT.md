# Deployment

How to put ClientSearch online on a server with [Coolify](https://coolify.io/docs), and keep its data safe. It takes four parts in one Coolify project: a Postgres database, the web server, the worker, and a storage bucket outside the server for backups. The web server and the worker are the same Docker image, started differently.

## Before you start

- A domain for the app, such as `app.clientsearch.example`, whose DNS points to the server. Keep the host name for good: passkeys and links in sent emails stop working under another.
- The settings in [ENVIRONMENT.md](ENVIRONMENT.md). Make each random key with the command given there, and save them all in a password manager before the first deploy. A backup holds data these keys encrypt, so a restore needs the same `TOTP_ENCRYPTION_KEY`, `PROVIDER_KEY_ENCRYPTION_KEY` and `PUSH_PRIVATE_KEY`.
- On the hosted service, the company's details in `src/lib/server/company.ts`. The privacy policy and terms show those that are missing.
- On the hosted service, Stripe set up as [BILLING.md](BILLING.md#set-up-stripe) says: the prices with their lookup keys, the customer portal, and the webhook with its events. A server with `DEPLOYMENT_MODE=self-hosted` needs no Stripe.

## 1. Database

Follow [First setup in Coolify](DATABASE.md#first-setup-in-coolify), steps 1 to 4. The database gets no public port, takes only TLS connections, and has an owner role for migrations and an app role that can only read and write rows. `npm run db:setup` makes both roles, so there is no SQL to run by hand.

## 2. Web server

1. Add an application from this repository's `main` branch with the **Dockerfile** build pack. Set **Ports Exposes** to `3000` and the domain to the `https://` address in `ORIGIN`.
2. Under **Advanced**, **Build**, set **Source commit availability** to **Available during build**. The image is not built without its commit ([Coolify: Dockerfile](https://coolify.io/docs/applications/build-packs/dockerfile)).
3. Mount Coolify's CA file ([DATABASE.md](DATABASE.md#first-setup-in-coolify), step 3).
4. Add the web server's variables from [ENVIRONMENT.md](ENVIRONMENT.md) and the three database URLs. For each, set **Build time** to **Not available during build**: the build needs none of them, and a build argument stays in the image.
5. For the first deploy, set **Custom Docker Options** to

   ```
   --entrypoint "sh -c 'node build/cli/setup-database.js && node build/cli/migrate.js && unset MIGRATION_DATABASE_URL DATABASE_SETUP_URL && exec node build/cli/serve.js'"
   ```

   and deploy. It makes the roles and the database, applies the migrations and starts the web server.
6. Once it is up, delete `DATABASE_SETUP_URL`, set **Custom Docker Options** to

   ```
   --entrypoint "sh -c 'node build/cli/migrate.js && unset MIGRATION_DATABASE_URL && exec node build/cli/serve.js'"
   ```

   and deploy again.

From then on each new version applies its own migrations and then starts. When a migration fails the new container never gets healthy, so Coolify removes it and the version before goes on serving ([Coolify: Rolling updates](https://coolify.io/docs/applications/deployments/rolling-updates)). Leave Coolify's **Pre-deployment command** empty: it runs in the old container, which does not have the new migrations, and is skipped on the first deploy.

## 3. Worker

Add it as [WORKER.md](WORKER.md#setting-it-up-in-coolify) says, from the same repository and branch, with the same source commit setting. It needs neither `MIGRATION_DATABASE_URL` nor `DATABASE_SETUP_URL`.

Deploy the web server first and the worker once it is healthy, on every new version, so the worker never runs before the migrations its code needs.

## 4. Check each deploy

| Check | What it answers |
| --- | --- |
| `curl -i <ORIGIN>/healthz` | 200 and `ok`: the web server runs and its database answers. |
| `curl -i <ORIGIN>/healthz/worker` | 200 and `ok`: a worker was alive in the last minute. |
| `curl <ORIGIN>/build.json` | The commit you deployed. |
| `curl -i <ORIGIN>/no-such-page` | 404 and the app's own page. |
| Sign up with a new address | The sign-in email arrives, which shows that `SMTP_URL` and `EMAIL_FROM` work. |
| The web server's and the worker's logs | No line at `error` or `fatal`. At start each names the provider keys it lacks. |
| Stripe, Developers, Webhooks (hosted only) | The endpoint's last deliveries were answered with 200. |

Point an uptime monitor at `/healthz` and `/healthz/worker`.

## 5. Backups

1. Make a private bucket outside this server, at a provider that encrypts what it stores. Cloudflare R2 [encrypts every object at rest](https://developers.cloudflare.com/r2/reference/data-security/) with AES-256 and takes uploads over TLS. Make an access key that reaches this bucket alone, and turn on two-factor sign-in for the provider's account.
2. In Coolify, open **Storage**, add the bucket and validate it ([Coolify: Cloudflare R2](https://coolify.io/docs/core/s3-storage/r2)).
3. In the database, under **Backups**, add a daily schedule, such as `0 4 * * *` ([Coolify: Backups](https://coolify.io/docs/databases/backups)). Name `clientsearch` as the database to back up. Coolify starts from its own first database, `postgres`, which holds nothing of ClientSearch.
4. In the schedule's **S3 storage** section, pick the bucket, turn on **Enable S3**, and set **Local copy** to **Delete after S3 upload**, so no unencrypted copy stays on the server.
5. Set **Days to keep** to `30` for the bucket. The privacy policy promises that deleted data is gone from backups by then.
6. Run a backup now, and see that its file is in the bucket and is not empty.

Coolify tells the team when a backup fails, so turn on one of its notification channels. The random keys are in no backup, which is why they belong in a password manager.

## 6. Restore

Coolify's **Import backup** button makes the superuser the owner of every table. ClientSearch then cannot read its data or apply migrations. Restore as the owner role instead, which gives both roles their privileges again.

**For a drill**, use a new database in Coolify, with SSL as in step 1. Do it before launch and every three months: a backup that was never restored is not known to work.

1. In a terminal in the web server's container, set the same three URLs for the new database, with `DATABASE_SETUP_URL` from its Internal URL, and make its roles:

   ```sh
   export DATABASE_SETUP_URL='...' MIGRATION_DATABASE_URL='...' DATABASE_URL='...'
   npm run db:setup
   ```

2. Download the newest backup from the bucket to the server. In the server's terminal, with the new database's container name:

   ```sh
   docker exec -i <container> pg_restore --username postgres --dbname clientsearch \
     --no-owner --no-privileges --role clientsearch_owner --exit-on-error --single-transaction < backup.dmp
   ```

   It prints nothing when all went well. One error undoes it all.
3. Back in the web server's container, run `npm run db:migrate`. It ends with `Migrations up to date`, which shows that the owner role has its tables.
4. Count what came back, as the app role:

   ```sh
   docker exec -it <container> psql --username postgres --dbname clientsearch \
     --command 'set role clientsearch_app' --command 'select count(*), max(created_at) from users'
   ```

   The newest account should be about as old as the backup.
5. Delete the downloaded file and the new database. Write down the date, how long it took and which backup it was.

**For real**, do the same, and then:

1. Stop the web server and the worker first, so nothing is written meanwhile, and take one more backup of the damaged database if it still answers.
2. Point both applications' URLs at the new database, deploy the web server and then the worker, and go through [the checks](#4-check-each-deploy).
3. Accounts deleted since the backup are back. The web server's log has an `Account deleted` line with the `userId` of each. Delete each one's workspaces and account again, as the owner role: `delete from workspaces where id in (select workspace_id from memberships where user_id = '<userId>' and role = 'owner'); delete from users where id = '<userId>';`
4. What was paid since the backup is not known to the app. In Stripe, under Developers, Webhooks, send the `invoice.paid` and `customer.subscription` events since then again, which gives those months back. The app has no record of the checkouts of packs and lifetime plans since then, so refund those payments in Stripe and tell their buyers.
5. If people's data was lost or seen by others, record it at `/admin/incidents`, which shows when a notice to the ANPD is due.
