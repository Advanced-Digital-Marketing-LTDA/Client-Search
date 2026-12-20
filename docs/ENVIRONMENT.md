# Environment variables

Set these in Coolify for the app and the worker ([WORKER.md](WORKER.md)). Secrets are read at runtime only and never reach the browser. The server refuses to start when a required value is missing or invalid, and the log line names every bad variable.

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
| `DATABASE_URL` | Web server, worker, `db:setup`, `retention` | The app role: reads and writes rows, can't change the schema. The web server checks it answers at startup and on every `/healthz`. |
| `MIGRATION_DATABASE_URL` | `db:migrate`, `db:setup` | The owner role that runs migrations. The web server never reads it. |
| `DATABASE_SETUP_URL` | `db:setup` only | A superuser connection, used once to create both roles and the database. Remove it after setup. |

## Worker

The worker reads only these. It refuses to start, naming every bad variable, when one is invalid.

| Variable | Required | What it does |
| --- | --- | --- |
| `DATABASE_URL` | Yes | The same app-role URL as the web server's. |
| `LOG_LEVEL` | No | As for the web server. Unset means `debug`. |
| `HOST` | No | Where the worker answers its health check. The image sets `0.0.0.0`. |
| `PORT` | No | The port of that health check, 1 to 65535. The image sets `3000`. On a machine that also runs the web server, use another port. |

## Sign-in and email

The web server reads these. Sign-in links, email confirmations and password resets go out through the SMTP server; a message counts as sent only when the server accepts it, and a refusal is logged with its reason, and the user sees an error page with the request id it was logged under.

| Variable | Required | What it does |
| --- | --- | --- |
| `SMTP_URL` | Yes | The outgoing mail server, as `smtps://user:password@smtp.example.com:465` (TLS from the start) or `smtp://user:password@smtp.example.com:587` (STARTTLS, which is then required). Percent-encode the user and password, writing `%` as `%25`. Leave out `user:password@` for a relay that trusts the server's address. The port defaults to 465 for `smtps` and 587 for `smtp`. Mail goes without TLS only to `localhost`, `127.0.0.1` or `[::1]`, for development and tests. Any provider works. |
| `EMAIL_FROM` | Yes | The sender, as `signin@example.com` or `ClientSearch <signin@example.com>`. The SMTP provider must allow this address. |
| `TOTP_ENCRYPTION_KEY` | Yes | 32 random bytes in base64 that encrypt authenticator-app secrets in the database. Make one with `openssl rand -base64 32`. Changing it turns off every authenticator app already set up, so keep it with the database backups. |
| `ADMIN_EMAILS` | Yes | Comma-separated emails of the operators, such as `owner@example.com,ops@example.com`. These accounts must turn on an authenticator app or a passkey before they can use the app. |

Passkeys are tied to the host name in `ORIGIN`, so keep it stable: passkeys made under one host don't work under another.

## Behind Coolify's proxy

Read by the Node adapter. Without them, the audit log records the proxy's address instead of the visitor's, and the rate limits count every visitor as one. The app refuses to start with an `https` `ORIGIN` and no `ADDRESS_HEADER`.

| Variable | Required | What it does |
| --- | --- | --- |
| `ADDRESS_HEADER` | Yes when `ORIGIN` is `https` | `X-Forwarded-For`, so the visitor's address is read from the header Coolify's proxy sets. Leave it unset when nothing sits in front of the app. |
| `XFF_DEPTH` | No | The number of proxies in front of the app, a whole number from 1; the adapter uses 1 when it is unset, which is right for Coolify. |

## Tests

These are read only by the test tooling, never by the app.

| Variable | Required | What it does |
| --- | --- | --- |
| `TEST_DATABASE_SETUP_URL` | Yes for `npm test` | Superuser connection to a test Postgres, such as `postgres://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable`. Each run creates its own database and roles there and drops them afterwards. |
| `APP_URL` | Yes for `npm run test:e2e` | Address of the running app the Playwright suite tests, such as `http://localhost:4330`. Use a host name, not an IP address, since passkeys refuse IP addresses; the app's `ORIGIN` must be the same address. |
| `EXPECTED_COMMIT` | Yes for `npm run test:e2e` | Commit the image was built from; the suite checks `/build.json` against it. |
| `E2E_SMTP_PORT` | Yes for `npm run test:e2e` | Port the suite's own mail catcher listens on at `127.0.0.1`. The app under test must send there: `SMTP_URL=smtp://127.0.0.1:<port>`. |
| `E2E_ADMIN_EMAIL` | Yes for `npm run test:e2e` | One address from the app's `ADMIN_EMAILS`, used to check that an admin must turn on two-factor sign-in. |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | No | Path to a Chromium binary to use instead of the one Playwright installs. |
