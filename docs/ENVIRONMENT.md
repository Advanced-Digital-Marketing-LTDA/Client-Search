# Environment variables

Set these in Coolify for the app (and, once it exists, the worker). Secrets are read at runtime only and never reach the browser. The server refuses to start when a required value is missing or invalid, and the log line names every bad variable.

## Core

| Variable | Required | What it does |
| --- | --- | --- |
| `ORIGIN` | Yes | Public HTTPS origin, such as `https://app.clientsearch.example`. |
| `HOST` | Yes in Coolify | `0.0.0.0` in the container. |
| `PORT` | Yes in Coolify | `3000`. |
| `LOG_LEVEL` | No | `fatal`, `error`, `warn`, `info`, `debug` or `trace`. Unset means `debug`, so every request and error is logged. |
| `SOURCE_COMMIT` | Build input | Full Git commit SHA, shown at `/build.json`. Coolify supplies it. |
