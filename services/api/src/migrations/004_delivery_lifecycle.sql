-- Issue #20: first-party email / Web Push delivery state and tenant data
-- lifecycle (retention and deletion) jobs. Additive only; safe to re-run.
-- Row-level security follows the 002/003 pattern (defence in depth; the API
-- and the jobs also filter by tenant_id in every statement).

-- --- Notification delivery state on the durable intent ---
-- The intent is the unit of work. It is never deleted by delivery: it moves
-- from 'pending' to 'sent', 'failed' or 'suppressed'. Recipients that are
-- finished (accepted by the provider, or permanently rejected) are recorded
-- in completed_recipients so a retry never re-sends to them.

ALTER TABLE notification_intents ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0;
ALTER TABLE notification_intents ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE notification_intents ADD COLUMN IF NOT EXISTS locked_until timestamptz;
ALTER TABLE notification_intents ADD COLUMN IF NOT EXISTS completed_recipients text[] NOT NULL DEFAULT '{}';
ALTER TABLE notification_intents ADD COLUMN IF NOT EXISTS sent_at timestamptz;
ALTER TABLE notification_intents ADD COLUMN IF NOT EXISTS last_error text;
ALTER TABLE notification_intents ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS notification_intents_due_idx
  ON notification_intents (next_attempt_at) WHERE status = 'pending';

-- 'retry' = the provider or network failed in a way that is worth retrying.
ALTER TABLE notification_attempts DROP CONSTRAINT IF EXISTS notification_attempts_outcome_check;
ALTER TABLE notification_attempts ADD CONSTRAINT notification_attempts_outcome_check
  CHECK (outcome IN ('sent', 'failed', 'skipped', 'retry'));
ALTER TABLE notification_attempts ADD COLUMN IF NOT EXISTS recipient text;
ALTER TABLE notification_attempts ADD COLUMN IF NOT EXISTS provider text;
ALTER TABLE notification_attempts ADD COLUMN IF NOT EXISTS provider_message_id text;
ALTER TABLE notification_attempts ADD COLUMN IF NOT EXISTS duration_ms integer;

-- --- Web Push subscriptions (one per browser endpoint per tenant) ---

CREATE TABLE IF NOT EXISTS webpush_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL REFERENCES users(id),
  endpoint text NOT NULL CHECK (char_length(endpoint) BETWEEN 1 AND 2048),
  p256dh text NOT NULL CHECK (char_length(p256dh) BETWEEN 1 AND 512),
  auth text NOT NULL CHECK (char_length(auth) BETWEEN 1 AND 512),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, endpoint)
);
CREATE INDEX IF NOT EXISTS webpush_subscriptions_tenant_idx ON webpush_subscriptions (tenant_id);

-- --- Tenant data lifecycle ---

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

-- Per-tenant override of the deployment's default retention periods.
-- NULL columns fall back to the deployment defaults (RETENTION_*_DAYS).
CREATE TABLE IF NOT EXISTS tenant_retention_policies (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  telemetry_days integer CHECK (telemetry_days >= 1),
  incident_days integer CHECK (incident_days >= 1),
  audit_days integer CHECK (audit_days >= 1),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tenant_deletion_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  requested_by uuid,
  requested_at timestamptz NOT NULL DEFAULT now(),
  execute_after timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'cancelled', 'completed')),
  completed_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS tenant_deletion_one_pending_idx
  ON tenant_deletion_requests (tenant_id) WHERE status = 'pending';

-- Job run log: counts only, never customer content. Kept after a tenant
-- purge as the evidence that the purge happened.
CREATE TABLE IF NOT EXISTS lifecycle_job_runs (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  job text NOT NULL CHECK (job IN ('retention', 'tenant_deletion')),
  dry_run boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  error text
);
CREATE INDEX IF NOT EXISTS lifecycle_job_runs_tenant_idx ON lifecycle_job_runs (tenant_id, started_at DESC);

-- --- Audit: append-only except for the retention/deletion purge ---
-- UPDATE is always refused. DELETE is allowed only inside a transaction
-- that set servitor.lifecycle_purge = 'on' (only the lifecycle jobs do).
-- This replaces the 003 function; migrations run in order, so 004 wins.

CREATE OR REPLACE FUNCTION prevent_audit_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND COALESCE(current_setting('servitor.lifecycle_purge', true), '') = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit_events is append-only';
END;
$$ LANGUAGE plpgsql;

-- --- Row-level security (defence in depth) ---

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['webpush_subscriptions', 'tenant_retention_policies', 'tenant_deletion_requests', 'lifecycle_job_runs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (tenant_id::text = COALESCE(current_setting(%L, true), %L) OR COALESCE(current_setting(%L, true), %L) = %L) WITH CHECK (tenant_id::text = COALESCE(current_setting(%L, true), %L) OR COALESCE(current_setting(%L, true), %L) = %L)',
      t || '_tenant_isolation', t,
      'app.tenant_id', '', 'app.tenant_id', '', '',
      'app.tenant_id', '', 'app.tenant_id', '', ''
    );
  END LOOP;
END $$;
