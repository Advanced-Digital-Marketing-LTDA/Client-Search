# Repository guidance

ClientSearch is a SvelteKit app (adapter-node, Node 24.19.0, npm 11.9.0, one lockfile) deployed to self-hosted Coolify on Contabo. Plans and task state live in the It's a Plan project CSEARCH.

- Private code lives in `src/lib/server` and is imported as `#lib/server/...`. Read configuration through the env module, which validates it and fails at startup with every bad variable named. Keep secrets out of defaults and client bundles.
- Log through `#lib/server/log.js`. Every caught error is logged with context and rethrown or turned into an explicit failure; never swallow an error and never add a fallback path that hides one.
- Tests cover functionality, properties (fast-check) and mutation (Stryker) only.
- The repo holds only prices users pay: plan and pack names, prices, credit amounts and credits per search. Provider costs, margins, discount rates and pricing reasoning never go in code, comments, tests, docs, commits or pull requests.
- Stripe Prices live in Stripe only and are found by lookup key, never named in environment variables.
- ClientSearch never visits, crawls or logs in to the sites it reports on; it only calls search APIs and the free public feeds listed in the scope.
- Document every new environment variable in `docs/ENVIRONMENT.md`.

Before committing, run `npm run check`, `npm test` and `npm run build`. For Docker or serving changes, also build the image and check the app, client assets, 404, `/healthz`, `/build.json` and `scripts/test-browser.mjs`.
