# Environment variables

Set these in Coolify for the app (and, once it exists, the worker). Secrets are read at runtime only and never reach the browser. The server refuses to start when a required value is missing or invalid, and the log line names every bad variable.

## Core

| Variable | Required | What it does |
| --- | --- | --- |
| `ORIGIN` | Yes | Public HTTPS origin, such as `https://app.clientsearch.example`. |
| `HOST` | Yes in Coolify | `0.0.0.0` in the container. |
| `PORT` | Yes in Coolify | `3000`. |
| `LOG_LEVEL` | No | `fatal`, `error`, `warn`, `info`, `debug` or `trace`. Unset means `debug`, so every request and error is logged. |
| `SOURCE_COMMIT` | Yes | Full Git commit SHA the build came from, or `local` on a developer machine. A build argument of the Docker image, which sets it at runtime too; Coolify supplies it. Shown at `/build.json` and in the startup log. |

## Database

All three are Postgres connection URLs. Each must name a role and its password and use `sslmode=verify-full&sslrootcert=<CA file>`. `sslmode=disable` is accepted only when the host is `localhost`, `127.0.0.1` or `[::1]`, for development and tests. Any other TLS mode, a repeated setting, or any other query setting (such as `host` or `user`, which would override the checked URL) is refused at startup. See [DATABASE.md](DATABASE.md) for the Coolify setup.

| Variable | Read by | What it does |
| --- | --- | --- |
| `DATABASE_URL` | Web server, `db:setup` | The app role: reads and writes rows, can't change the schema. The web server checks it answers at startup and on every `/healthz`. |
| `MIGRATION_DATABASE_URL` | `db:migrate`, `db:setup` | The owner role that runs migrations. The web server never reads it. |
| `DATABASE_SETUP_URL` | `db:setup` only | A superuser connection, used once to create both roles and the database. Remove it after setup. |

## Tests

These are read only by the test tooling, never by the app.

| Variable | Required | What it does |
| --- | --- | --- |
| `TEST_DATABASE_SETUP_URL` | Yes for `npm test` | Superuser connection to a test Postgres, such as `postgres://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable`. Each run creates its own database and roles there and drops them afterwards. |
| `APP_URL` | Yes for `npm run test:e2e` | Address of the running app the Playwright suite tests, such as `http://127.0.0.1:4330`. |
| `EXPECTED_COMMIT` | Yes for `npm run test:e2e` | Commit the image was built from; the suite checks `/build.json` against it. |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | No | Path to a Chromium binary to use instead of the one Playwright installs. |
