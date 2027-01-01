# Environment variables

Set these in Coolify for the app ([DEPLOYMENT.md](DEPLOYMENT.md)) and the worker ([WORKER.md](WORKER.md)). Secrets are read at runtime only and never reach the browser. The server refuses to start when a required value is missing or invalid, and the log line names every one of those.

Provider keys, Stripe's settings and the Android app's never stop the web server or the worker from starting. While one is missing, what it turns on stays off. One that is wrong counts as missing, together with the ones it goes with, and is logged at `error` with the variable and the reason. An empty value counts as missing. An account in `ADMIN_EMAILS` sees which are set, missing or wrong, on the web server and the worker, under **Server settings** (`/admin/settings`), with what the two are set differently, whether the worker runs, and each service that failed the last run on the app's key. No value is ever shown.

## Core

| Variable | Required | What it does |
| --- | --- | --- |
| `ORIGIN` | Yes | Public HTTPS origin, such as `https://app.clientsearch.example`. |
| `HOST` | Yes in Coolify | `0.0.0.0` in the container. |
| `PORT` | Yes in Coolify | `3000`. |
| `LOG_LEVEL` | No | `fatal`, `error`, `warn`, `info`, `debug` or `trace`. Unset means `debug`, so every request and error is logged. `db:setup`, `db:migrate` and `retention` read it too, and refuse an invalid value. |
| `SOURCE_COMMIT` | Yes | Full Git commit SHA the build came from, or `local` on a developer machine. A build argument of the Docker image, which sets it at runtime too; Coolify supplies it once **Source commit availability** is **Available during build**. Shown at `/build.json` and in the startup log. |

## Database

All three are Postgres connection URLs. Each must name a role and its password and use `sslmode=verify-full&sslrootcert=<CA file>`. `sslmode=disable` is accepted only when the host is `localhost`, `127.0.0.1` or `[::1]`, for development and tests. Any other TLS mode, a repeated setting, or any other query setting (such as `host` or `user`, which would override the checked URL) is refused at startup. In Coolify, [`compose.yaml`](../compose.yaml) builds them, so set the variables below the table instead.

| Variable | Read by | What it does |
| --- | --- | --- |
| `DATABASE_URL` | Web server, worker, `db:setup`, `retention` | The app role: reads and writes rows, can't change the schema. The web server checks it answers at startup and on every `/healthz`. |
| `MIGRATION_DATABASE_URL` | `db:migrate`, `db:setup` | The owner role that runs migrations. The web server and the worker never read it. |
| `DATABASE_SETUP_URL` | `db:setup` only | A superuser connection, which creates both roles and the database. |

`compose.yaml` reads these:

| Variable | Required | What it does |
| --- | --- | --- |
| `DATABASE_HOST` | Yes | The host in the Internal URL of the PostgreSQL resource in Coolify, between `@` and `:5432`. |
| `DATABASE_PASSWORD` | Yes | The password of that resource's `postgres` user, in letters and digits, as Coolify makes it. Only the `setup` service gets it. |
| `SERVICE_PASSWORD_64_OWNER`, `SERVICE_PASSWORD_64_APP` | Made by Coolify | The passwords of the two roles. |

## Worker

The worker reads only these. It refuses to start, naming every bad variable, when a required one is invalid. It runs the saved searches and sends the alerts of what they find, so it needs the same provider, mail and notification settings as the web server.

| Variable | Required | What it does |
| --- | --- | --- |
| `DATABASE_URL` | Yes | The same app-role URL as the web server's. |
| `LOG_LEVEL` | No | As for the web server. Unset means `debug`. |
| `HOST` | No | Where the worker answers its health check. The image sets `0.0.0.0`. |
| `PORT` | No | The port of that health check, 1 to 65535. The image sets `3000`. On a machine that also runs the web server, use another port. |
| `ORIGIN` | Yes | The same value as the web server's. The emails of new finds link to it. |
| `SMTP_URL`, `EMAIL_FROM` | Yes | The same values as the web server's ([Sign-in and email](#sign-in-and-email)), for the emails of new finds ([ALERTS.md](ALERTS.md)). |
| `PUSH_PRIVATE_KEY` | Yes | The same value as the web server's ([Notifications](#notifications)). With another value, push services refuse every notification. |
| `DEPLOYMENT_MODE` | Yes | The same value as the web server's ([Deployment mode and provider keys](#deployment-mode-and-provider-keys)). |
| `PROVIDER_KEY_ENCRYPTION_KEY` | Yes | The same value as the web server's. With another value, every search on a saved key fails. |
| `STRIPE_SECRET_KEY` | No, `hosted` only | The same value as the web server's ([Billing](#billing)). |
| The app's own provider keys | No, `hosted` only | The same values as the web server's, checked the same way. A provider left out has its searches fail on the worker, logged with the provider; without `ANTHROPIC_API_KEY` no search on the app's keys runs, logged at `warn` for each workspace. |

## Sign-in and email

The web server reads these. Sign-in links, email confirmations and password resets go out through the SMTP server; a message counts as sent only when the server accepts it, and a refusal is logged with its reason, and the user sees an error page with the request id it was logged under.

| Variable | Required | What it does |
| --- | --- | --- |
| `SMTP_URL` | Yes | The outgoing mail server, as `smtps://user:password@smtp.example.com:465` (TLS from the start) or `smtp://user:password@smtp.example.com:587` (STARTTLS, which is then required). Percent-encode the user and password, writing `%` as `%25`. Leave out `user:password@` for a relay that trusts the server's address. The port defaults to 465 for `smtps` and 587 for `smtp`. Mail goes without TLS only to `localhost`, `127.0.0.1` or `[::1]`, for development and tests. Any provider works. |
| `EMAIL_FROM` | Yes | The sender, as `signin@example.com` or `ClientSearch <signin@example.com>`. The SMTP provider must allow this address. |
| `TOTP_ENCRYPTION_KEY` | Yes | 32 random bytes in base64 that encrypt authenticator-app secrets in the database. Make one with `openssl rand -base64 32`. Changing it turns off every authenticator app already set up, so keep it with the database backups. |
| `ADMIN_EMAILS` | Yes | Comma-separated emails of the operators, such as `owner@example.com,ops@example.com`. These accounts must turn on an authenticator app or a passkey before they can use the app. |
| `FREE_ACCOUNT_EMAILS` | No, `hosted` only | Comma-separated emails of accounts that get everything without paying, such as `owner@example.com`. From its first page on, such an account has what the lifetime plan gives: it saves its own keys under Settings, Provider keys, and uses no credits. It takes none of the lifetime places. It keeps this once its email is off the list. Refused when `DEPLOYMENT_MODE` is `self-hosted`, where every account is free. |

Passkeys are tied to the host name in `ORIGIN`, so keep it stable: passkeys made under one host don't work under another.

## Notifications

The web server and the worker read this. Notifications also need the app on `https`; browsers make an exception only for `localhost`.

| Variable | Required | What it does |
| --- | --- | --- |
| `PUSH_PRIVATE_KEY` | Yes | 32 random bytes in base64: the key that signs the notifications of new finds on phones and computers ([ALERTS.md](ALERTS.md#notifications)). Make one with `openssl rand -base64 32`; the public key is worked out from it. Changing it stops notifications on every device until its user turns them on again, so keep it with the database backups. Push services also get the address in `EMAIL_FROM`, to reach the operator. |

## Deployment mode and provider keys

The web server and the worker read these. `DEPLOYMENT_MODE` decides whose keys each search and AI call uses, and whether searches take credits:

- `hosted`: the ClientSearch service. Workspaces on a hosted plan use the app's own keys below and pay in credits ([SEARCH.md](SEARCH.md#credits)). Lifetime workspaces use the keys they save under Settings, Provider keys, except for Telegram alerts, which stay on the app's bot.
- `self-hosted`: a server someone runs for themselves. Every workspace uses the keys it saves under Settings, Provider keys, Telegram included, and the app keys below are left out.

A source turns on once the key it needs is there, and stays off without one.

| Variable | Required | What it does |
| --- | --- | --- |
| `DEPLOYMENT_MODE` | Yes | `hosted` or `self-hosted`, as above. |
| `PROVIDER_KEY_ENCRYPTION_KEY` | Yes | 32 random bytes in base64 that encrypt the provider keys workspaces save. Make one with `openssl rand -base64 32`; it must differ from `TOTP_ENCRYPTION_KEY`. Changing it makes every saved key unreadable, and each search that needs one then fails with an error naming this variable, so keep it with the database backups. |

The app's own keys, read only when `DEPLOYMENT_MODE` is `hosted`. Each is optional; leave out a provider to keep its source off. At startup the web server and the worker each log a warning naming every provider left out. Paste each value as the provider's dashboard shows it, with no spaces.

| Variable | Provider | What it turns on |
| --- | --- | --- |
| `PERPLEXITY_API_KEY` | Perplexity | Main search runner, past-hour finds |
| `XAI_API_KEY` | xAI | X search |
| `BRIGHT_DATA_API_KEY` and `BRIGHT_DATA_ZONE` | Bright Data | Google results, past hour. Set both: the API key and the name of the SERP API zone. |
| `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD` | DataForSEO | Google results at volume. Set both: the API login and API password from the dashboard. |
| `GEMINI_API_KEY` | Gemini | Broad finds from Google's index |
| `PARALLEL_API_KEY` | Parallel | Broad AI search |
| `YOU_API_KEY` | You.com | Extra index |
| `BRAVE_API_KEY` | Brave | Second index |
| `TAVILY_API_KEY` | Tavily | Second index |
| `EXA_API_KEY` | Exa | Industry forums by path |
| `APIFY_API_TOKEN` | Apify | Whole Indeed ads, Reddit posts and Instagram posts ([SEARCH.md](SEARCH.md#apify)) |
| `GOOGLE_MAPS_API_KEY` | Google Maps | Map search ([MAPS.md](MAPS.md)). A key from a Google Cloud project with billing on and Places API (New) enabled, restricted to that API. |
| `PRISMCRAWL_API_KEY` | PrismCrawl | Instagram search ([INSTAGRAM.md](INSTAGRAM.md)) and job search ([OPENINGS.md](OPENINGS.md)). They need `ANTHROPIC_API_KEY` too. |
| `ANTHROPIC_API_KEY` | Anthropic | Scoring, drafts of buyer phrases, reply ideas and checks of websites ([MAPS.md](MAPS.md#checks-of-websites)). Searches on the app's keys need it: without it none can be saved and none run. |
| `TELEGRAM_BOT_TOKEN` | Telegram | Telegram alerts. The token @BotFather gives for a bot of the app's own: one with no webhook, whose messages no other program reads ([ALERTS.md](ALERTS.md#telegram)). |

A self-hosted server sends its email through `SMTP_URL`, like the sign-in emails, so it needs no email key in settings.

## Billing

The hosted service sells its plan and credits through Stripe ([BILLING.md](BILLING.md) has the setup). Until both are set, the service runs and sells nothing: `/pricing` is a 404, Plan and credits says nothing can be bought right now, and new accounts have no credits to search with. Billing jobs already queued wait until the worker has the key. They are left out when `DEPLOYMENT_MODE` is `self-hosted`.

| Variable | Read by | What it does |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | Web server, worker | The Stripe account's secret key (`sk_live_...`), or a restricted one (`rk_live_...`). |
| `STRIPE_WEBHOOK_SECRET` | Web server | The signing secret (`whsec_...`) of the webhook endpoint at `<ORIGIN>/api/stripe/events`, which proves an event came from Stripe. |

## Browser

Checks of websites photograph homepages in a browser that runs in a container of its own ([MAPS.md](MAPS.md#the-browser)). `compose.yaml` runs it and sets this variable on both sides, so there is nothing to set in Coolify.

| Variable | Read by | What it does |
| --- | --- | --- |
| `BROWSER_SOCKETS` | Worker, browser | The folder where the two meet, over Unix sockets. Required, and the same folder for both: `/run/clientsearch` in the images, a volume they share. |

Without the images, start the worker and then `npm run browser` with the same `BROWSER_SOCKETS`, such as `/tmp`, after `npx playwright install chromium-headless-shell`.

## Android app

Both are optional, and read by the web server only. [ANDROID.md](ANDROID.md) has the setup.

| Variable | What it does |
| --- | --- |
| `ANDROID_CERT_SHA256` | The SHA-256 fingerprint of the certificate the Android app is signed with, as `keytool` shows it. The server vouches for that app at `/.well-known/assetlinks.json`, so Android shows it without an address bar and opens the site's links in it. |
| `ANDROID_APP_URL` | The `https://` address the app is downloaded from. `/install` offers it once it is set. Needs `ANDROID_CERT_SHA256`. |

`android/build.sh` reads these to build the app. Of these, the server reads only its own `ORIGIN`. The **Android app** workflow takes the address, the keystore and its password from the repository's settings that [ANDROID.md](ANDROID.md) lists, numbers the version itself, and uses the Android SDK of GitHub's runner.

| Variable | What it does |
| --- | --- |
| `ORIGIN` | The server's address, which the app opens. |
| `VERSION_CODE` | The app's version, a whole number higher than the last one's. |
| `ANDROID_KEYSTORE` | The path of the keystore file that signs the app. |
| `ANDROID_KEYSTORE_PASSWORD` | Its password. |
| `ANDROID_HOME` | The path of the Android SDK. |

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
| `TEST_LOCK_BASE` | Set by the test-lock jobs | Commit that `sh scripts/test-lock.sh mutation` compares against: only files changed since it are mutation tested. |
| `APP_URL` | Yes for `npm run test:e2e` | Address of the running app the Playwright suite tests, such as `http://localhost:4330`. Use a host name, not an IP address, since passkeys refuse IP addresses; the app's `ORIGIN` must be the same address. |
| `HOSTED_APP_URL` | Yes for `npm run test:e2e` | Address of a second app the suite buys credits on, such as `http://localhost:4333`: the same build, database and settings, but with `DEPLOYMENT_MODE=hosted`, its own `ORIGIN` and `PORT`, `STRIPE_SECRET_KEY=sk_test_clientsearch`, `STRIPE_WEBHOOK_SECRET=whsec_clientsearch`, any `ANDROID_CERT_SHA256`, `ANDROID_APP_URL=https://downloads.example/clientsearch.apk`, and any `PERPLEXITY_API_KEY`, `XAI_API_KEY`, `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` and `APIFY_API_TOKEN`, so its search builder offers those engines. The suite never searches on them there. |
| `EXPECTED_COMMIT` | Yes for `npm run test:e2e` | Commit the image was built from; the suite checks `/build.json` against it. |
| `E2E_SMTP_PORT` | Yes for `npm run test:e2e` | Port the suite's own mail catcher listens on at `127.0.0.1`. The app under test must send there: `SMTP_URL=smtp://127.0.0.1:<port>`. |
| `E2E_OUTSIDE_PORT` | Yes for `npm run test:e2e` and for the app under test | Port the suite's own stand-in for Perplexity, Google Maps, PrismCrawl, Claude, Telegram and Stripe listens on at `127.0.0.1`. Start the app under test with `NODE_OPTIONS=--import=$PWD/e2e/outside.mjs`, which sends its calls to them there. |
| `E2E_OUTSIDE_ONLY` | Yes for the worker beside `npm run test:e2e` | `https://places.googleapis.com,https://api.prismcrawl.com,https://api.anthropic.com`. Start the worker with the same `NODE_OPTIONS` as the app: it then sends only its calls to Google Maps, PrismCrawl and Claude to the stand-in, which scores no post for it, so the suite's saved searches find nothing there. |
| `E2E_ADMIN_EMAIL` | Yes for `npm run test:e2e` | One address from the app's `ADMIN_EMAILS`, used to check that an admin must turn on two-factor sign-in. |
| `E2E_DATABASE_URL` | Yes for `npm run test:e2e` | The `DATABASE_URL` of the app under test. The suite stores finds there, as the worker would, to test the list of finds. Never point it at a production database. |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | No | Path to a Chromium binary to use instead of the one Playwright installs. `npm test` needs one of the two as well: `npx playwright install chromium-headless-shell`. |
