# Worker

The worker is a second process from the same Docker image as the web server. It runs background jobs from a queue in Postgres, so no other service is needed. It runs the saved searches ([SEARCH.md](SEARCH.md#runs)), scoring what they find ([SCORING.md](SCORING.md)), the daily retention sweep, the emails and notifications of new finds ([ALERTS.md](ALERTS.md)), Stripe's events, the end of a month's plan credits, checkouts left open and automatic top-ups ([BILLING.md](BILLING.md)), the clients' monthly reports ([REPORTS.md](REPORTS.md)), and checks every 5 minutes for reply ideas and searches for ordinary posts ([COMMUNITIES.md](COMMUNITIES.md#ordinary-posts)) lost with their server.

## How it works

- **Jobs** live in the `jobs` table. A worker takes the oldest due job under a 5-minute lease, and no other worker takes it while the lease lasts. When the lease runs out, the job's handler is told to stop and the next worker may take the job again, so a handler that ignores that signal can still be running when a second one starts. Every handler must be safe to run twice. A worker that stops mid-job leaves the lease to run out the same way.
- **Retries.** A failed attempt is logged at `error` level with the job, the attempt number and the error, and the job runs again after a wait that starts at 30 seconds and doubles each time, up to an hour. With the default of 5 attempts, the waits are 30 seconds, then 1, 2 and 4 minutes. After its last attempt it is marked `failed` with the error on the row.
- **Schedules** live in `job_schedules`. Each time one comes due, the worker queues one job for it and moves it to its next run. Runs missed while no worker was running are skipped, with a `warn` line saying how many, rather than all run at once.
- **Heartbeat.** Every 15 seconds the worker records that it is alive in `worker_heartbeats`. If no worker has done so for 60 seconds, the web server's `/healthz/worker` answers 503 `worker unavailable` and logs why. Point an uptime monitor at it. The web server's own `/healthz`, which the image's health check calls, checks only the web server and its database, so the web app deploys and stays up before the worker exists and while it is down.
- **Stopping.** On `SIGTERM` (as Coolify sends on redeploy or stop) the worker takes no new job, finishes the one it is running, closes its connection and exits 0. A failure of the queue itself, such as the database not answering, stops the worker with exit code 1 and a `fatal` log line, so Coolify restarts it.
- **Listeners.** Beside its jobs, the worker listens to Bluesky's live stream for the saved searches ([SOURCES.md](SOURCES.md#runs)), saving its place in `stream_cursors`. A listener that fails in a way it cannot recover from, or ends before the worker is stopped, stops the jobs too, and a job loop that fails stops the listeners. Either is logged at `error` as `Worker stopping: part of it failed`, with the part; a part that then fails while stopping is logged as `Worker part failed while stopping`, and the worker exits 1 so Coolify restarts it.
- **Cleanup.** The retention sweep deletes jobs that finished more than 30 days ago and heartbeats of workers silent for a day.

## Setting it up in Coolify

1. In the project, add a second application from the same repository and branch as the web server, with the **Dockerfile** build pack.
2. Under **General**, set **Custom Docker Options** to `--entrypoint "node build/cli/worker.js"` ([Coolify: Custom Docker options](https://coolify.io/docs/applications/builds/custom-docker-options)). Leave the domain empty: the worker serves no pages.
3. Give it the environment variables in [ENVIRONMENT.md](ENVIRONMENT.md#worker), and the same CA file mount as the web server (see [DATABASE.md](DATABASE.md)).
4. Keep the image's health check. The worker answers `GET /healthz` on `PORT` with `ok` while its heartbeat is recent and 503 once it is not, so Coolify sees a stuck worker as unhealthy.
5. Set **Source commit availability** to **Available during build** under **Advanced**, **Build**, as the image needs it.
6. Deploy it, once the web server of the same version is healthy, since that one applies the migrations. Its log shows `Worker started` with the job kinds and schedules it runs.

Run one worker. More can run side by side, since each job is leased to one of them.

## On a developer machine

`npm run build`, then `PORT=3001 npm run worker`, since the web server already listens on 3000. It reads `DATABASE_URL`, `LOG_LEVEL`, `ORIGIN`, the mail settings and the provider settings from `.env`.
