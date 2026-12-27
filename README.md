# ClientSearch

ClientSearch finds public posts, comments, jobs and gigs where someone wants to hire, across Reddit, X, job boards, forums and the open web, for freelancers and agencies in any industry. AI scores each find and suggests a reply. The user acts from their own account; ClientSearch never logs in, posts or sends anywhere on those sites.

Built on SvelteKit with adapter-node, Node 24.19.0 and npm 11.9.0.

## Develop

```sh
cp .env.example .env   # then set real passwords
npm ci --ignore-scripts
npm run build
npm run db:setup       # once, creates the roles and database
npm run db:migrate
npx playwright install chromium-headless-shell   # photographs homepages, in the tests too
npm run check
TEST_DATABASE_SETUP_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable npm test
npm run dev
```

Sign-in mail needs an SMTP server. For development, run any mail catcher on this machine and point `SMTP_URL` at it, such as `smtp://127.0.0.1:1025`.

The end-to-end suite starts its own mail catcher and stand-in for Perplexity, Google Maps, PrismCrawl, Claude, Telegram and Stripe; run the built app against them with `E2E_OUTSIDE_PORT=2526`, `NODE_OPTIONS=--import=$PWD/e2e/outside.mjs`, `SMTP_URL=smtp://127.0.0.1:2525`, `ORIGIN=http://localhost:4330`, `ADDRESS_HEADER=X-Forwarded-For`, `XFF_DEPTH=1` (each test sends its own address, so rate limits stay per test) and `DEPLOYMENT_MODE=self-hosted` (the suite saves provider keys), and a second app beside it in hosted mode (`HOSTED_APP_URL` in [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md#tests)), the worker with the same settings, `E2E_OUTSIDE_ONLY=https://places.googleapis.com,https://api.prismcrawl.com,https://api.anthropic.com` and `BROWSER_SOCKETS=/tmp`, so it searches the map, Instagram and Google Jobs on the stand-in and nothing else, and `BROWSER_SOCKETS=/tmp npm run browser`, which photographs the stand-in's homepages, then `APP_URL=http://localhost:4330 HOSTED_APP_URL=http://localhost:4333 EXPECTED_COMMIT=local E2E_SMTP_PORT=2525 E2E_OUTSIDE_PORT=2526 E2E_ADMIN_EMAIL=<one of ADMIN_EMAILS> E2E_DATABASE_URL=<the app's DATABASE_URL> npm run test:e2e`.

`npm run test:mutation` runs Stryker over `src`. Tests cover functionality, properties and mutation only.

`npm run scan:secrets` checks every file that `.gitignore` does not exclude for keys and passwords, and fails if it finds no files; CI also runs it, with `npm audit`, on each pull request.

## Build and run

```sh
npm run build
npm start
```

```sh
docker build --build-arg SOURCE_COMMIT=$(git rev-parse HEAD) -t clientsearch .
docker run --rm -p 127.0.0.1:3000:3000 -e ORIGIN=http://localhost:3000 -e DATABASE_URL=... -e SMTP_URL=... -e EMAIL_FROM=... -e TOTP_ENCRYPTION_KEY=... -e PUSH_PRIVATE_KEY=... -e ADMIN_EMAILS=... -e DEPLOYMENT_MODE=self-hosted -e PROVIDER_KEY_ENCRYPTION_KEY=... clientsearch
```

Every environment variable is listed in [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md); putting it online, its backups and restoring one are in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md); the database setup, the daily retention sweep and the incident register are in [docs/DATABASE.md](docs/DATABASE.md); the worker and its job queue are in [docs/WORKER.md](docs/WORKER.md); map search is in [docs/MAPS.md](docs/MAPS.md); Instagram search is in [docs/INSTAGRAM.md](docs/INSTAGRAM.md); job search is in [docs/OPENINGS.md](docs/OPENINGS.md); the emails and notifications of new finds are in [docs/ALERTS.md](docs/ALERTS.md); the plan, the credit packs and Stripe are in [docs/BILLING.md](docs/BILLING.md); the Android app is in [docs/ANDROID.md](docs/ANDROID.md).

## Logs

The server writes JSON lines to stdout. Each request gets an `x-request-id` header and the same `requestId` in its log lines. Every error is logged with its stack and cause chain; error pages show the request id so a report can be matched to its log line.

## Licence

[PolyForm Shield 1.0.0](LICENSE); see [COMMERCIAL.md](COMMERCIAL.md).
