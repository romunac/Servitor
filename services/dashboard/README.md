# Servitor dashboard

The web dashboard for Servitor: React 19, TypeScript, Vite and Tailwind CSS, tested with Vitest and Testing Library.

## What it shows

- **Sign in** with a Servitor account (email and password). The access token stays in memory; the refresh token is kept in the tab's `sessionStorage`, so a reload keeps you signed in and closing the tab signs you out.
- **Tenant choice** from `GET /v1/me`. With one tenant it opens directly; with several you pick one, and can switch from the header.
- **Fleet**: hosts by health state (healthy, stale, offline, no temperature sensor) and a table with the latest temperature, CPU and memory, last seen time and agent version. Hosts that need attention come first. The view is live: it follows the API's fleet stream (`GET /v1/tenants/:tenantId/fleet/stream`, a new snapshot every 5 seconds), shows **Live** while connected, and reconnects by itself, fetching a snapshot and retrying after 2, 5, 10 and then every 30 seconds when the stream drops. Host pages update from the same stream.
- **Host detail** (`#/hosts/<id>`): current values and 24-hour, 7-day and 30-day history charts for temperature, CPU and memory from `GET /v1/tenants/:tenantId/hosts/:hostId/history`. The line is the average of each interval and the band its minimum and maximum; a gap means the host sent no samples.

- **Incidents** (`#/incidents`): active incidents (critical first) and resolved ones, with the host, the reading, the status, the owner and when each opened. An incident (`#/incidents/<id>`) shows its facts, notes and timeline, naming people by email from `GET /v1/tenants/:tenantId/members`. Analysts and tenant admins can acknowledge, assign, change the severity, add notes and resolve (after a confirmation, since resolving cannot be undone); read-only managers see the same without the controls. The incident list refreshes every 15 seconds (the API has no incident stream yet), and the Incidents tab shows how many are active.

- **Alert policies** (`#/policies`): every policy with its metric, warning and critical thresholds, how long a breach must last, hysteresis, state and version. Tenant admins can add a policy, edit one and turn it on or off; the form checks the same rules as the API (critical above warning, hysteresis smaller than the gap between them, whole seconds up to a day) before sending. Turning a policy off, or changing its metric, resolves its open incidents, so the screen says so first. Other roles see the list only.

## Run it locally

Start the API first (see the repository README; it listens on port 8080), then:

```sh
cd services/dashboard
npm ci
npm run dev
```

Open http://localhost:5173. The dev server proxies `/v1` to the API, so the browser sees one origin and the API needs no CORS settings. Point it at another API with `SERVITOR_API_URL=http://host:port npm run dev`.

## Checks

```sh
npm run typecheck
npm test
npm run build   # writes dist/
```

CI runs the same checks and `npm audit --audit-level=high` in the `dashboard` job.

## Production

`Dockerfile` builds the public edge image: the dashboard is built with Node and copied into a `caddy:2-alpine` image at `/srv/dashboard`. `deploy/production/compose.yaml` builds it for the `caddy` service, and `deploy/production/Caddyfile` serves the dashboard on the same domain as the API (`/v1/*`, `/health` and `/ready` go to the API). See `docs/production-operations.md`. `scripts/smoke-edge.sh` tests the routing against a built image.
