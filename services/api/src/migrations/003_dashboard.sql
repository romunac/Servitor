-- Issue #8: tenant-scoped dashboard and incident workflow.
-- Additive only. Extends the incidents table from 001 and adds alert
-- policies, incident notes/events, and notification intents/attempts.
-- Row-level security follows the same pattern as 002: the API sets
-- app.tenant_id per request; policies are defence in depth and the API
-- also enforces tenant checks in application code on every path.

-- --- Alert policies (versioned) ---

CREATE TABLE IF NOT EXISTS alert_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  metric text NOT NULL CHECK (metric IN ('temperature_c', 'cpu_percent', 'memory_percent')),
  warning_threshold double precision NOT NULL,
  critical_threshold double precision NOT NULL,
  sustained_seconds integer NOT NULL DEFAULT 0 CHECK (sustained_seconds >= 0),
  hysteresis double precision NOT NULL DEFAULT 0 CHECK (hysteresis >= 0),
  enabled boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (warning_threshold < critical_threshold),
  CHECK (hysteresis < critical_threshold - warning_threshold)
);
CREATE INDEX IF NOT EXISTS alert_policies_tenant_idx ON alert_policies (tenant_id, enabled);

-- Append-only snapshot of every version of a policy.
CREATE TABLE IF NOT EXISTS alert_policy_versions (
  id bigserial PRIMARY KEY,
  policy_id uuid NOT NULL REFERENCES alert_policies(id),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  version integer NOT NULL CHECK (version >= 1),
  name text NOT NULL,
  metric text NOT NULL,
  warning_threshold double precision NOT NULL,
  critical_threshold double precision NOT NULL,
  sustained_seconds integer NOT NULL,
  hysteresis double precision NOT NULL,
  enabled boolean NOT NULL,
  changed_by uuid REFERENCES users(id),
  changed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (policy_id, version)
);

-- --- Incidents: extend the 001 table ---

ALTER TABLE incidents ADD COLUMN IF NOT EXISTS policy_id uuid REFERENCES alert_policies(id);
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS policy_version integer;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS metric text CHECK (metric IN ('temperature_c', 'cpu_percent', 'memory_percent'));
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS current_value double precision;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS acknowledged_by uuid REFERENCES users(id);
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS acknowledged_at timestamptz;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS assigned_to uuid REFERENCES users(id);

-- Dedup guarantee: at most one open incident per (tenant, host, rule).
CREATE UNIQUE INDEX IF NOT EXISTS incidents_one_open_idx
  ON incidents (tenant_id, host_id, rule_key) WHERE status IN ('open', 'in_progress');
CREATE INDEX IF NOT EXISTS incidents_tenant_status_idx ON incidents (tenant_id, status, opened_at DESC);

-- --- Incident notes (append-only by API design) ---

CREATE TABLE IF NOT EXISTS incident_notes (
  id bigserial PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents(id),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  author_id uuid REFERENCES users(id),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS incident_notes_incident_idx ON incident_notes (incident_id, created_at);

-- --- Incident timeline events ---

CREATE TABLE IF NOT EXISTS incident_events (
  id bigserial PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents(id),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  actor_id uuid REFERENCES users(id),
  event_type text NOT NULL CHECK (event_type IN ('opened', 'acknowledged', 'assigned', 'severity_changed', 'note_added', 'resolved', 'recovered')),
  from_value text,
  to_value text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS incident_events_incident_idx ON incident_events (incident_id, created_at);

-- --- Notification intents and delivery attempts ---

CREATE TABLE IF NOT EXISTS notification_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  incident_id uuid NOT NULL REFERENCES incidents(id),
  channel text NOT NULL CHECK (channel IN ('email', 'webpush')),
  dedup_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'suppressed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (incident_id, channel, dedup_key)
);
CREATE INDEX IF NOT EXISTS notification_intents_tenant_idx ON notification_intents (tenant_id, status);

CREATE TABLE IF NOT EXISTS notification_attempts (
  id bigserial PRIMARY KEY,
  intent_id uuid NOT NULL REFERENCES notification_intents(id),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  attempted_at timestamptz NOT NULL DEFAULT now(),
  outcome text NOT NULL CHECK (outcome IN ('sent', 'failed', 'skipped')),
  detail text
);
CREATE INDEX IF NOT EXISTS notification_attempts_intent_idx ON notification_attempts (intent_id, attempted_at);
-- Tolerate a partial earlier apply of this migration (before tenant_id existed).
ALTER TABLE notification_attempts ADD COLUMN IF NOT EXISTS tenant_id uuid REFERENCES tenants(id);

-- --- Append-only audit ---

CREATE OR REPLACE FUNCTION prevent_audit_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_events_no_update ON audit_events;
CREATE TRIGGER audit_events_no_update
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_mutation();

-- --- Row-level security (defence in depth) ---

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['alert_policies', 'alert_policy_versions', 'incident_notes', 'incident_events', 'notification_intents', 'notification_attempts'] LOOP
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
