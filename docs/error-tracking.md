# Error tracking (Sentry)

The API reports errors, a sample of request traces, and `console.warn` / `console.error` logs to Sentry. It sends nothing unless a DSN is configured, so tests, CI and local runs are unaffected. The agent and the dashboard do not use Sentry.

## What is reported

| Signal | Source |
|---|---|
| Errors | Unhandled route errors with a 5xx status (Sentry's Express integration), plus errors the code catches itself: telemetry ingest, alert evaluation, notification dispatch, lifecycle jobs, startup, `jobs` and `migrate`. Each carries a `component` tag. |
| Traces | 20% of requests; 1% of `POST /v1/telemetry`; never `/health`, `/ready`, `/metrics` or the fleet stream. Express, PostgreSQL, Redis and outgoing HTTPS are traced automatically. |
| Logs | `console.warn` and `console.error` only. |
| Cron monitor | `servitor-lifecycle-jobs`, checked in on every lifecycle run (every 6 hours by default). Sentry creates the monitor on the first check-in. |

## Configuration

| Variable | Purpose |
|---|---|
| `SENTRY_DSN` or `SENTRY_DSN_FILE` | The project's DSN. Empty or unset turns Sentry off. In production it is the Docker secret `secrets/sentry_dsn`. |
| `SENTRY_ENVIRONMENT` | `production`, `staging` or `development`. Defaults to `NODE_ENV`. |
| `SENTRY_RELEASE` | Set at image build time: `SENTRY_RELEASE=servitor-api@$(git rev-parse --short HEAD) docker compose -f deploy/production/compose.yaml build`. |

The DSN only allows sending events, but anyone holding it could use up the quota, so it is handled like the other secrets and never committed. The Sentry key also has a rate limit.

Every entry point starts with `node --enable-source-maps --import ./dist/instrument.js`. The `--import` is required because ESM evaluates all imports before the entry file runs. Source maps make stack traces point at the TypeScript files.

## Privacy

- No user data, cookies, query strings or request and response bodies are collected, and only the `user-agent`, `content-type` and `content-length` request headers are kept.
- `beforeSend` (`src/sentry-config.ts`) removes the same fields again, plus `Authorization`, cookie and forwarded-address headers, in case an SDK default changes.
- Local variables are not captured. Events use the fixed server name `servitor-api`, so container hostnames are not sent.
- Tags hold opaque IDs only (tenant, intent). Never add host names, emails, IP addresses or metric values.
- In the Sentry project's Security & Privacy settings, keep the data scrubber on and turn on "Prevent storing of IP addresses".
- Sentry stores this organization's data in the US. List Sentry as a subprocessor in the privacy notice before onboarding customers.
