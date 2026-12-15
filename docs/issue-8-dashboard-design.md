# Issue #8 — Tenant-scoped dashboard and incident workflow: design

Status: implemented and merged to main as PR #12 (built on branch `issue-8-dashboard`, base main `c1ed9f81`).
Depends on: issue #7 (per-agent identity, user auth, RBAC) — merged as PR #11.
Out of scope: predictive analytics, automated remediation hooks, environment discovery.

## Goal

Deliver the first tenant-scoped operations workflow: fleet visibility, alert
policies, incident resolution, and audit — through the API that a dashboard
UI will consume. There is no frontend in this issue; the "dashboard" is the
set of tenant-scoped fleet/host views, plus an SSE live stream and a CSV
fleet export that a UI can build on.

## Health states

Computed per host from durable telemetry (constants in `evaluate.ts`):

| State | Meaning |
|---|---|
| `healthy` | Last seen within 5 min and latest sample within 5 min. |
| `stale` | Last seen within 30 min, but the latest sample is older than 5 min. |
| `offline` | Not seen for 30 min or more. |
| `sensor_missing` | Host reports CPU/memory but has never reported `temperature_c` (in the last 24 h window). Takes precedence over `stale`, not over `offline`. |

Sensor availability is derived, not stored: a host "supports" a metric when a
sample for it exists in the window. `hosts` already stores `agent_version`
and `last_seen_at`; no agent change is needed.

## Data model (migration `003_dashboard.sql`)

New tables, all tenant-scoped with the same RLS pattern as migration 002
(`app.tenant_id` set per request, `FORCE ROW LEVEL SECURITY`):

- `alert_policies` — one current row per policy: `tenant_id`, `name`,
  `metric` (`temperature_c` | `cpu_percent` | `memory_percent`),
  `warning_threshold`, `critical_threshold`, `sustained_seconds`,
  `hysteresis`, `enabled`, `version` (starts at 1), `created_by`,
  `updated_at`. Validation (API + CHECK): `warning_threshold <
  critical_threshold`, `sustained_seconds >= 0`, `hysteresis >= 0` and
  `hysteresis < critical_threshold - warning_threshold`.
- `alert_policy_versions` — append-only snapshot of every version of a
  policy (policy id, version, thresholds, sustained, hysteresis, changed by,
  changed at). An update writes a new snapshot and bumps `version`.
- `incidents` (extended from 001) — new columns: `policy_id`,
  `policy_version`, `metric`, `current_value`, `acknowledged_by`,
  `acknowledged_at`, `assigned_to`. A partial unique index
  `(tenant_id, host_id, rule_key) WHERE status IN ('open', 'in_progress')`
  is the dedup guarantee: at most one open incident per rule. `rule_key`
  is `policy:<policy_id>:<metric>`. Status stays `open` | `in_progress` |
  `resolved` (001 CHECK unchanged).
- `incident_notes` — `incident_id`, `author_id`, `body`, `created_at`.
  Notes are append-only by API design (no update/delete endpoints).
- `incident_events` — per-incident timeline: `incident_id`, `actor_id`,
  `event_type` (`opened`, `acknowledged`, `assigned`, `severity_changed`,
  `note_added`, `resolved`, `recovered`), `from_value`, `to_value`,
  `created_at`.
- `notification_intents` — one row per (incident, channel, severity):
  `tenant_id`, `incident_id`, `channel` (`email` | `webpush`),
  `dedup_key`, `status` (`pending` | `sent` | `failed` | `suppressed`),
  `created_at`. Unique on `(incident_id, channel, dedup_key)`.
- `notification_attempts` — `intent_id`, `attempted_at`, `outcome`
  (`sent` | `failed` | `skipped`), `detail`. No delivery channel is
  implemented in this issue, so evaluation records attempts with outcome
  `skipped` and detail `no delivery channel configured`; the intent,
  dedup, and attempt history are real and auditable, delivery is future
  work (issue #9/#10).

Audit: `audit_events` (001) is now enforced append-only by a trigger that
rejects UPDATE and DELETE. Policy, membership/access, enrollment, incident,
and notification events are all written there via the existing `audit()`
helper. RLS is added for the new tables.

## Rule evaluation (`services/api/src/evaluate.ts`)

Pure-ish, exported `evaluateTenant(db, tenantId, now?)` so it is testable
without HTTP:

1. Load enabled policies for the tenant and the latest sample per host per
   metric (from durable `metric_samples`, never from a cache).
2. Breach level per host/policy: `critical` when value >= critical
   threshold, `warning` when value >= warning threshold, else none.
3. Sustained duration: the breach must hold for `sustained_seconds` — all
   samples in `[now - sustained, now]` must breach at that level (0 means
   the latest sample is enough).
4. Hysteresis / recovery: an open incident recovers only when the value
   falls below the *warning* threshold minus hysteresis (fully clear). A
   value in the hysteresis band leaves the incident open. A rise from
   `warning` to `critical` escalates the incident, and a fall from
   `critical` to `warning` de-escalates it (severity change event + audit
   in both cases; a new notification intent only on escalation).
5. Dedup: open incidents are found by the partial unique index; evaluation
   updates the existing incident's severity/current value instead of
   opening a second one. A breach after a resolved incident opens a new
   incident.
6. Notification intents are created on open and on escalation, deduped by
   `(incident_id, channel, dedup_key)`; an attempt row is recorded for
   each intent.

Evaluation runs asynchronously: after a telemetry batch commits, the API
fires `evaluateTenant` without awaiting it (fire-and-forget, errors logged,
never fails the 202). Operators/tests can also run it synchronously via
`POST /v1/tenants/:tenantId/evaluate` (analyst or above).

## API (all in `server.ts`, all tenant-scoped, all via `requireTenant`)

Reads — `read_only_manager` minimum:

- `GET /v1/tenants/:tenantId/fleet` — fleet summary: one entry per host
  with temperature/CPU/memory latest values, heartbeat/last-seen, agent
  version, sensor availability, and computed health state, plus fleet
  counts by state.
- `GET /v1/tenants/:tenantId/hosts/:hostId` — host detail with the same
  fields plus metric history (`?metric=temperature_c&from=&to=&limit=`).
- `GET /v1/tenants/:tenantId/hosts/:hostId/history` — one metric's history
  summarised for a chart: `?metric=` (required), `from` and `to` (ISO 8601,
  default the 24 hours up to now; `to` is exclusive; at most 93 days) and
  `bucket` (seconds, 60 to 86400). Each point is one bucket with `start`,
  `avg`, `min`, `max` and `count`. Without `bucket` the API picks the
  smallest of 1 min, 5 min, 15 min, 30 min, 1 h, 3 h, 6 h, 12 h or 1 day that
  gives at most 240 points (a day is 15-minute buckets, a week 1-hour
  buckets); an explicit `bucket` that would give more than 1000 points is
  refused with `too_many_points`. A bucket with no samples is left out, so a
  chart shows an offline period as a gap rather than a flat line.
- `GET /v1/tenants/:tenantId/incidents` — list, filterable by
  `?status=&severity=&hostId=`.
- `GET /v1/tenants/:tenantId/incidents/:incidentId` — detail with notes
  and events.
- `GET /v1/tenants/:tenantId/policies` — list policies with versions.
- `GET /v1/tenants/:tenantId/audit` — audit history (`?limit=`).
- `GET /v1/tenants/:tenantId/members` — the tenant's members (`id`, `email`, `role`), so a UI can name who acknowledged or owns an incident and offer assignees.
- `GET /v1/tenants/:tenantId/fleet/export` — CSV fleet snapshot
  (report/export path, same tenant/role checks).
- `GET /v1/tenants/:tenantId/fleet/stream` — SSE live subscription:
  auth is enforced before streaming starts; a snapshot is pushed on
  connect and every 5 s until the client disconnects.

Writes:

- `POST /v1/tenants/:tenantId/policies` (`tenant_admin`) — create policy.
- `PATCH /v1/tenants/:tenantId/policies/:policyId` (`tenant_admin`) —
  update: validates, bumps `version`, snapshots the new version, audits.
- `POST /v1/tenants/:tenantId/evaluate` (`analyst`) — run evaluation now.
- `POST /v1/tenants/:tenantId/incidents/:incidentId/acknowledge`
  (`analyst`) — sets `acknowledged_by`/`acknowledged_at`, event + audit.
- `POST /v1/tenants/:tenantId/incidents/:incidentId/assign`
  (`analyst`, body `{userId}`) — sets `assigned_to`, status to
  `in_progress`, event + audit.
- `POST /v1/tenants/:tenantId/incidents/:incidentId/notes`
  (`analyst`, body `{body}`) — appends a note, event + audit.
- `POST /v1/tenants/:tenantId/incidents/:incidentId/severity`
  (`analyst`, body `{severity}`) — changes severity, event + audit.
- `POST /v1/tenants/:tenantId/incidents/:incidentId/resolve`
  (`analyst`) — status `resolved`, `resolved_at`, event + audit.

Every write is transactional, sets `app.tenant_id` for RLS, and audits with
actor and timestamps. Cross-tenant access returns 403 and is audit-logged,
exactly as in issue #7. `read_only_manager` can read but cannot write:
policy creation, evaluation, and incident actions return 403 for that role.

## What alerts are (and are not)

Alerts are an operational aid, not guaranteed hardware protection. Thresholds
are per-host-class guesses until benchmarked; a missed sample, a dead agent,
or a sensor that never reports cannot trigger a thermal alert, which is why
`stale`, `offline`, and `sensor_missing` are first-class health states.
Delivery (email/Web Push) is not implemented; intents and attempts are
recorded so delivery can be added without changing the incident model.

## Tests

- `services/api/src/dashboard.test.ts` — integration tests against a real
  PostgreSQL 16 database: fleet/health states, policy validation and
  versioning, evaluation opening/dedup/escalation/recovery with hysteresis,
  incident workflow (ack, assign, notes, severity, resolve), cross-tenant
  and role denials, audit append-only trigger, SSE auth, CSV export.
- `server.test.ts` updated to apply migration 003 and truncate the new
  tables.

## Notes for review

- Same auth approach as issue #7 (scrypt passwords, hand-rolled HS256 JWT
  with `node:crypto`); no new npm dependencies.
- SSE is a snapshot poll, not a Redis pub/sub feed: simple, testable, and
  honest about latency (5 s). A push-based feed is future work.
- Health thresholds (5 min stale, 30 min offline) are constants, chosen
  for an MVP; they should be made per-tenant configurable later.
