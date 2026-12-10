# Alert delivery: email and Web Push

Issues #20 (implementation) and #17 (evidence). This page describes what is implemented, how to configure it, and what has and has not been verified.

## What happens when an incident opens

1. The policy evaluator opens (or escalates) an incident and records one **notification intent** per channel (`email`, `webpush`). The intent is durable and starts as `pending`. Re-evaluation never creates a duplicate: intents are unique per incident, channel and severity.
2. The **dispatcher** (`services/api/src/notify.ts`) claims due intents for the channels that have a configured transport, sends to each recipient, and records one **attempt** row per recipient.
3. The intent ends as `sent`, `failed` or `suppressed`. It is never deleted by delivery. Only the retention job deletes it, together with its resolved incident (see [data lifecycle](data-lifecycle.md)).

The dispatcher runs every `NOTIFY_DISPATCH_INTERVAL_MS` (default 5 s), and also straight after an evaluation that opened or escalated an incident.

### Recipients

| Channel | Recipients |
|---|---|
| Email | Every user with the `tenant_admin` or `analyst` role in the incident's tenant. `read_only_manager` users are not emailed. |
| Web Push | Every browser subscription registered for the tenant (`POST /v1/tenants/:tenantId/webpush-subscriptions`). |

Recipients are always read inside the intent's own tenant. Tests check that another tenant's users and subscriptions are never used.

### Outcomes, retries and idempotency

| Provider result | Attempt `outcome` | What happens next |
|---|---|---|
| Accepted (SMTP `250`, push service `201`) | `sent` | The recipient is marked finished, so a retry never re-sends to it. |
| Temporary failure (SMTP `4xx`, network error or timeout, push `429` or `5xx`) | `retry` | The intent stays `pending`. `next_attempt_at` backs off exponentially (`NOTIFY_BASE_BACKOFF_MS`, doubling, capped at 1 h). |
| Permanent failure (SMTP `5xx`, push `400`/`403`/`413`) | `failed` | The recipient is marked finished, without success. |
| Push subscription gone (`404`/`410`) | `failed` | The subscription is deleted. |
| No recipients at all | `skipped` | The intent becomes `suppressed`. |

- An intent becomes `sent` when every recipient is finished and at least one accepted. A partial failure is kept in `last_error` (prefixed `partial:`).
- After `NOTIFY_MAX_ATTEMPTS` attempts (default 8) that still have temporary failures, the intent becomes `failed`, or `sent` if someone already accepted it.
- **Provider outage:** intents wait in `pending` and are retried; nothing is lost. If no transport is configured for a channel, its intents stay `pending` with no attempts, and are delivered once the channel is configured.
- **Concurrency:** each claim takes a lease (`locked_until`) using `FOR UPDATE SKIP LOCKED`, so several API instances can dispatch at once. A test runs three dispatchers in parallel and checks that no recipient is sent the same intent twice.
- **At-least-once, not exactly-once.** If a process dies after the provider accepted a message but before the outcome was written, the lease expires and that recipient can get the message again. Emails carry a stable `Message-ID` (`<hash(intent, recipient)@servitor.notification>`), and push messages a stable `Topic`, so duplicates can be recognised.

## Configuration

Delivery is off unless explicitly enabled. Secrets come from the environment or from files (`NAME_FILE`, e.g. Docker secrets); they are never in source control, and `.env` is ignored by Git. All settings are listed in `services/api/.env.example`.

| Setting | Meaning |
|---|---|
| `NOTIFY_EMAIL_ENABLED=true` | Turns email on. Also needs `NOTIFY_EMAIL_FROM`, and either `SMTP_URL` (secret) or `SMTP_HOST`/`SMTP_PORT`/`SMTP_USER`/`SMTP_PASS` (secret). With host settings, STARTTLS is required unless `SMTP_SECURE=true` (implicit TLS). |
| `NOTIFY_WEBPUSH_ENABLED=true` | Turns Web Push on. Also needs `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` (secret) and `VAPID_SUBJECT` (`mailto:` or `https:`). Generate the keys once with `npx web-push generate-vapid-keys`. |
| `APP_BASE_URL` | Adds an incident link to messages. |

At startup the API logs the enabled channels (`notification_channels [...]`), and a `notification_config` warning for any channel that is enabled but incompletely configured. `GET /metrics` exposes `servitor_notification_channel_configured{channel}`.

### Web Push API

| Endpoint | Role | Purpose |
|---|---|---|
| `GET /v1/webpush/public-key` | none | The VAPID public key for `PushManager.subscribe`. Returns 404 when Web Push is not configured. |
| `POST /v1/tenants/:tenantId/webpush-subscriptions` | any member | Body: the browser's `PushSubscription` JSON (`endpoint` must be `https://`, plus `keys.p256dh` and `keys.auth`). Upserts on endpoint. |
| `DELETE /v1/tenants/:tenantId/webpush-subscriptions/:id` | owner or tenant admin | Removes a subscription. |
| `GET /v1/tenants/:tenantId/notifications` | any member | Intents with their attempts: outcome, provider, provider message id, duration, detail. |

The dashboard UI does not register a service worker yet, so browser subscription is available through the API only.

## Verifying delivery safely

**Automated (CI, no provider, no credentials).** `services/api/src/delivery.test.ts` covers:

- success, retryable failure then success (only the unsent recipient is retried), permanent failure, retries exhausted, gone push subscription, no recipients, an unconfigured channel left pending, concurrent dispatchers, and tenant isolation;
- the **real SMTP transport** against a local SMTP server answering `250`, `451` and `550`;
- the full path from enrolled-agent telemetry to provider acceptance, through the HTTP API.

**End-to-end evidence run.** `services/api/scripts/alert-e2e-evidence.ts` runs the real API, dispatcher and SMTP transport. It posts telemetry with an enrolled agent credential, and prints a JSON record with each timestamp and latency kept separate: ingest → intent, ingest → provider acceptance, SMTP session, and destination receipt. It uses a disposable database and deletes its test tenant afterwards.

```sh
cd services/api
DATABASE_URL=postgres://…/servitor_evidence npx tsx scripts/alert-e2e-evidence.ts
```

The run above uses a local SMTP capture server as the controlled destination. To test a **provider sandbox** (for example a Mailtrap or SES sandbox), set `EVIDENCE_SMTP_URL`, `EVIDENCE_TO` (a sandbox inbox address) and optionally `EVIDENCE_PROVIDER_LABEL`. Keep these in your shell or a secret manager, never in the repository, logs or screenshots; the script never prints the URL. Then confirm inbox delivery in the sandbox, and add that confirmation and its timestamp to the record by hand. Provider acceptance alone does not prove delivery.

## Evidence recorded

| Date (UTC) | Destination | Runs | Outcome | Ingest → intent | Ingest → provider acceptance | SMTP session | Ingest → destination receipt |
|---|---|---|---|---|---|---|---|
| 2026-12-10 | Local SMTP capture server (controlled; same machine) | 5 | 5/5 `sent`; recipient and Message-ID matched at the destination | median 4 ms (4–6) | median 132 ms (127–138) | median 118 ms (115–122) | median 131 ms (126–137) |

Conditions: Linux container (4 vCPU), Node 22, PostgreSQL 16 on the same host, agent commit `0bb3299` plus this change. This measures Servitor's own dispatch path only. It **excludes** real network and provider latency, and it is **not** a provider-delivery measurement. No provider sandbox or real inbox delivery has been recorded yet; that remains open in #17.

## Limitations

- Supported providers: any SMTP relay (provider-agnostic), and standards-based Web Push (VAPID) to browser push services. There are no provider-specific HTTP email APIs, no SMS, and no chat integrations.
- Delivery-status webhooks (bounces, complaints) are not consumed. `sent` means the provider accepted the message, not that a person received or read it.
- There are no per-user notification preferences or quiet hours yet.
- The `<5 s` alert target has been measured only for the local path above. It is not a delivery guarantee.
