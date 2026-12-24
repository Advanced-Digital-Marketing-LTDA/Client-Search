# Deployment

How to put ClientSearch online on a server with [Coolify](https://coolify.io/docs), and keep its data safe. It takes four parts in one Coolify project: the web server, a Postgres database, the worker, and a storage bucket outside the server for backups. You add the web server, and a workflow makes the database and the worker. The web server and the worker are the same Docker image, started differently.

## Before you start

- A domain for the app, such as `app.clientsearch.example`, whose DNS points to the server. Keep the host name for good: passkeys and links in sent emails stop working under another.
- The settings in [ENVIRONMENT.md](ENVIRONMENT.md). Make each random key with the command given there, and save them all in a password manager before the first deploy. A backup holds data these keys encrypt, so a restore needs the same `TOTP_ENCRYPTION_KEY`, `PROVIDER_KEY_ENCRYPTION_KEY` and `PUSH_PRIVATE_KEY`.
- The details of the company that runs this server, in `src/lib/server/company.ts`: replace them with your own when you host a copy yourself. The privacy policy and terms name them, and the server refuses to start with one missing.
- On the hosted service, Stripe set up as [BILLING.md](BILLING.md#set-up-stripe) says: the prices with their lookup keys, the customer portal, and the webhook with its events. A server with `DEPLOYMENT_MODE=self-hosted` needs no Stripe.

## 1. Web server

1. Add an application from this repository's `main` branch with the **Dockerfile** build pack. Set **Ports Exposes** to `3000` and the domain to the `https://` address in `ORIGIN`.
2. Under **Advanced**, **Build**, set **Source commit availability** to **Available during build**. The image is not built without its commit ([Coolify: Dockerfile](https://coolify.io/docs/applications/build-packs/dockerfile)).
3. Add the web server's variables from [ENVIRONMENT.md](ENVIRONMENT.md), without the three database URLs: the next part sets those. Provider keys, Stripe's settings and the Android app's can follow later: **Server settings** in the app shows an admin which are missing or wrong. For each, set **Build time** to **Not available during build**: the build needs none of them, and a build argument stays in the image.

There is no need to deploy it yet.

## 2. Database and worker

The **Set up Coolify** workflow makes both through Coolify's API and connects them:

1. In Coolify, open **Settings**, **Advanced** and turn on **API access**. The dashboard needs an `https://` address, since the token must not travel in the clear.
2. Under **API Tokens**, make a token with the permissions `read`, `read:sensitive`, `write`, `deploy` and `delete`, for the team that owns the web server.
3. In this repository on GitHub, under **Settings**, **Secrets and variables**, **Actions**, add the variable `COOLIFY_URL`, the dashboard's address with no path, and the secret `COOLIFY_TOKEN`.
4. Under **Actions**, open **Set up Coolify** and press **Run workflow** on `main`.
5. When it is green, delete the token in Coolify and the secret in GitHub. Nothing uses them afterwards.

It creates the database `clientsearch-db` beside the web server, with no public port and TLS only. It gives the web server its connection, deploys it so that its first start makes the roles and the tables, and then deletes the superuser's connection from its variables. The container of that first start keeps it in its Docker settings until the next deploy. Last, it adds the worker, `clientsearch-worker`, as a copy of the web server with its own start command. Each is healthy before the next begins.

Running it again leaves what already runs as it is, and finishes what an earlier run did not. It stops before changing anything when the web server or a worker already points to a database elsewhere.

When the web server's log says `The server does not support SSL connections`, the database was cut off during its very first start, before it had its certificate. It holds no data yet: delete `clientsearch-db` in Coolify and run the workflow again. It makes a new database and replaces the old one's connection and certificate.

## 3. Each push

A push to `main` deploys the web server and the worker. The database is a resource of its own, so its container and its data stay as they are. Each of the two applies the new migrations before it starts, one at a time: whichever comes second waits for the first. When a migration fails the new container never gets healthy, so Coolify removes it and the version before goes on serving ([Coolify: Rolling updates](https://coolify.io/docs/applications/deployments/rolling-updates)). Leave Coolify's **Pre-deployment command** empty: it runs in the old container, which does not have the new migrations, and is skipped on the first deploy.

A variable that both read, such as a provider's key, has to be changed on both: **Server settings** in the app shows where they differ.

## 4. Check each deploy

| Check | What it answers |
| --- | --- |
| `curl -i <ORIGIN>/healthz` | 200 and `ok`: the web server runs and its database answers. |
| `curl -i <ORIGIN>/healthz/worker` | 200 and `ok`: a worker was alive in the last minute. |
| `curl <ORIGIN>/build.json` | The commit you deployed. |
| `curl -i <ORIGIN>/no-such-page` | 404 and the app's own page. |
| Sign up with a new address | The sign-in email arrives, which shows that `SMTP_URL` and `EMAIL_FROM` work. |
| The web server's and the worker's logs | No line at `error` or `fatal`, except `Worker health check failed` from before the worker was up. At start each names the provider keys it lacks. |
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

### The list of deleted accounts

A restore must delete again the accounts deleted since the backup, also when the damaged database and the app's logs are gone. So copy the ids of deleted accounts to the bucket every 10 minutes, from the server itself:

1. Install [rclone](https://rclone.org/s3/#cloudflare-r2) on the server and run `rclone config` as root to add the bucket under the name `backups`. An R2 key that reaches one bucket alone needs `no_check_bucket = true`.
2. Save this as `/usr/local/bin/clientsearch-deletions`, with the database's container name and the bucket's name, and make it executable:

   ```bash
   #!/bin/bash
   set -euo pipefail
   list=$(docker exec <container> psql --username postgres --dbname clientsearch --no-align --tuples-only --set ON_ERROR_STOP=1 \
     --command "select details->>'userId', created_at from security_events where event = 'account_deleted' and succeeded and created_at > now() - interval '31 days' order by created_at desc")
   printf '%s\n' "$list" | rclone rcat "backups:<bucket>/deletions/<container>/$(date -u +%F).txt"
   ```

3. Add `/etc/cron.d/clientsearch-deletions` with the line `*/10 * * * * root systemd-cat -t clientsearch-deletions /usr/local/bin/clientsearch-deletions`. A failed run shows its error in `journalctl -t clientsearch-deletions`.
4. In the bucket's settings, delete objects under `deletions/` after 30 days.
5. Ten minutes later, see that the day's file is in the bucket.

## 6. Restore

Coolify's **Import backup** button makes the superuser the owner of every table. ClientSearch then cannot read its data or apply migrations. Restore as the owner role instead, which gives both roles their privileges again.

Setup and migrations run in a container of their own, so they work while the web server is stopped and never touch its database. On the server, write the new database's three URLs to a file `restore.env`, one `NAME=value` a line with no quotes: `DATABASE_SETUP_URL` from its Internal URL, `MIGRATION_DATABASE_URL` and `DATABASE_URL`, built as [DATABASE.md](DATABASE.md#a-database-made-by-hand), step 4, says. Then, with the web server's image (`docker images`) and the network of the new database (`docker inspect`), define:

```sh
chmod 600 restore.env
clientsearch() {
  docker run --rm --network <network> --env-file restore.env \
    --volume /data/coolify/ssl/coolify-ca.crt:/etc/ssl/certs/coolify-ca.crt:ro <image> node "build/cli/$1.js"
}
```

### Restore into a new database

1. In Coolify, make a new database as in [DATABASE.md](DATABASE.md#a-database-made-by-hand), steps 1 to 3, of the same Postgres version, and write `restore.env` for it.
2. Run `clientsearch setup-database`, which makes its roles.
3. Download the backup from the bucket to the server, and load it with the new database's container name:

   ```sh
   docker exec -i <container> pg_restore --username postgres --dbname clientsearch \
     --no-owner --no-privileges --role clientsearch_owner --exit-on-error --single-transaction < backup.dmp
   ```

   It prints nothing when all went well. One error undoes it all.
4. Run `clientsearch migrate`. Its output has a line with `Migrations up to date`, which shows that the owner role has its tables, and ends with `Command finished`.
5. As the app role, look at what came back:

   ```sh
   docker exec -i <container> psql --username postgres --dbname clientsearch \
     --command 'set role clientsearch_app' --command 'select count(*) from users' --command 'select max(created_at) from jobs'
   ```

   The worker queues a job every few minutes, so the newest job is about as old as the backup.

### The drill

A backup that was never restored is not known to work. Before launch and every three months, restore the newest one into a new database. Write down the date, how long it took and which backup it was. See, too, that the newest list of deleted accounts is from the last 10 minutes. Then delete that database, the downloaded file and `restore.env`.

### After a loss

1. Stop the worker and the web server, so nothing is written meanwhile. Save the web server's log first, since stopping deletes it.
2. If the damaged database still answers, back it up once more, and list the accounts deleted since the backup you will restore: `select details->>'userId', created_at from security_events where event = 'account_deleted' and succeeded order by created_at desc`. If it does not, take them from the newest [list of deleted accounts](#the-list-of-deleted-accounts) in the bucket. Those of the last 10 minutes are in the saved log, as `Account deleted` lines with the `userId`.
3. [Restore into a new database](#restore-into-a-new-database).
4. Delete those accounts again, before the worker can send them anything. A backup from before the deletion brings back their billing too, so this also queues the job that ends it in Stripe, as the app does when a user deletes an account. For each:

   ```sh
   docker exec -i <container> psql --username postgres --dbname clientsearch \
     --set ON_ERROR_STOP=1 --single-transaction --set user=<userId> <<'SQL'
   set role clientsearch_owner;
   create temp table gone on commit drop as
     select workspace_id from memberships where user_id = :'user' and role = 'owner';
   insert into jobs (kind, payload, run_at, max_attempts)
     select 'end-billing', jsonb_build_object(
       'customerIds', jsonb_agg(customer_id),
       'sessionIds', (select coalesce(jsonb_agg(session_id), '[]') from checkouts
         where workspace_id in (select workspace_id from gone) and closed_at is null and session_id is not null),
       'topUps', (select coalesce(jsonb_agg(jsonb_build_object('topUpId', t.id, 'customerId', b.customer_id, 'startedAt', t.started_at)), '[]')
         from top_ups t join billing_accounts b using (workspace_id)
         where workspace_id in (select workspace_id from gone) and t.closed_at is null)
     ), now(), 50
     from billing_accounts where workspace_id in (select workspace_id from gone) having count(*) > 0;
   delete from email_tokens where email = (select email from users where id = :'user');
   delete from workspaces where id in (select workspace_id from gone);
   delete from users where id = :'user';
   SQL
   ```

   It ends with `DELETE 1`, or `DELETE 0` for an account made after the backup. `INSERT 0 1` means the account had billing: once the worker runs, its log has `Customer of a deleted workspace deleted` for it.
5. On the hosted service, turn automatic top-up off for everyone, also before the worker starts. The backup lacks the credits and top-ups since, and what users turned off since, so the worker could charge cards it should not:

   ```sh
   docker exec -i <container> psql --username postgres --dbname clientsearch --command 'set role clientsearch_app' \
     --command "update billing_accounts b set top_up_since = null from memberships m join users u on u.id = m.user_id where m.workspace_id = b.workspace_id and m.role = 'owner' and b.top_up_since is not null returning u.email"
   ```

   Keep the addresses it prints for step 9.
6. Turn off every link that shares a client's report, also before the web server starts. The backup may hold links that users turned off since, which must never work again:

   ```sh
   docker exec -i <container> psql --username postgres --dbname clientsearch --command 'set role clientsearch_app' \
     --command "update client_reports r set share_key = null from clients c join memberships m using (workspace_id) join users u on u.id = m.user_id where c.id = r.client_id and m.role = 'owner' and r.share_key is not null returning u.email, r.client_name, r.month"
   ```

   Tell those users that they can share the reports again with a new link.
7. Mount Coolify's CA file in the web server and the worker ([DATABASE.md](DATABASE.md#a-database-made-by-hand), step 3), point their URLs at the new database, deploy the web server and then the worker, and go through [the checks](#4-check-each-deploy). Delete `restore.env` and the downloaded file.
8. Give the new database its own [backup schedule](#5-backups), and put its container's name in the script that lists deleted accounts. Until you do, it has neither.
9. On the hosted service, go through Stripe from the backup's time on:
   - Under Developers, Webhooks, send these events again: `invoice.paid`, `customer.subscription.updated`, `customer.subscription.deleted`, `charge.refunded` and `charge.dispute.closed`. Customers the backup knows get their months back, and what was refunded is taken back again.
   - The app has no record of the packs, automatic top-ups' too, lifetime plans and first monthly plans bought since. Cancel those subscriptions and refund those payments in Stripe, and tell their buyers.
   - When that is done, tell the users whose addresses step 5 printed that automatic top-up is off, and that they can turn it on again at `/settings/billing`.
10. If people's data was lost or seen by others, record it at `/admin/incidents`, which shows when a notice to the ANPD is due.
