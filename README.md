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
npm run check
TEST_DATABASE_SETUP_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable npm test
npm run dev
```

`npm run test:mutation` runs Stryker over `src`. Tests cover functionality, properties and mutation only.

## Build and run

```sh
npm run build
npm start
```

```sh
docker build --build-arg SOURCE_COMMIT=$(git rev-parse HEAD) -t clientsearch .
docker run --rm -p 127.0.0.1:3000:3000 -e ORIGIN=http://localhost:3000 -e DATABASE_URL=... clientsearch
```

Every environment variable is listed in [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md); the database setup is in [docs/DATABASE.md](docs/DATABASE.md).

## Logs

The server writes JSON lines to stdout. Each request gets an `x-request-id` header and the same `requestId` in its log lines. Every error is logged with its stack and cause chain; error pages show the request id so a report can be matched to its log line.

## Licence

[PolyForm Shield 1.0.0](LICENSE); see [COMMERCIAL.md](COMMERCIAL.md).
