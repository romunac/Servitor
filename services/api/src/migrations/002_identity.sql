-- Issue #7: per-agent identity, enrollment, user auth and RBAC.
-- Additive only. Secrets are stored as hashes, never in plaintext.
-- Row-level security below is defence in depth: the API also enforces
-- tenant checks in application code on every path, and RLS must never
-- be treated as the only check. When app.tenant_id is unset (migrations,
-- bootstrap, enrollment lookup) the policies fall back to allowing the
-- query; once the API sets it for a request, rows of other tenants are
-- invisible to that transaction.

CREATE TABLE IF NOT EXISTS enrollment_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  host_id uuid,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS enrollment_tokens_hash_idx ON enrollment_tokens (token_hash);
CREATE INDEX IF NOT EXISTS enrollment_tokens_tenant_idx ON enrollment_tokens (tenant_id, expires_at);

CREATE TABLE IF NOT EXISTS agent_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  host_id uuid NOT NULL REFERENCES hosts(id),
  credential_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  rotated_from uuid REFERENCES agent_credentials(id),
  revoked_at timestamptz,
  last_used_at timestamptz
);
-- At most one active credential per host.
CREATE UNIQUE INDEX IF NOT EXISTS agent_credentials_one_active_idx
  ON agent_credentials (host_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tenant_memberships (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('tenant_admin', 'analyst', 'read_only_manager')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refresh_tokens_hash_idx ON refresh_tokens (token_hash);

-- Row-level security (defence in depth, FORCE so it also applies to the
-- table owner). Policies key rows to the per-request app.tenant_id the
-- API sets with SET LOCAL inside each transaction.
ALTER TABLE hosts ENABLE ROW LEVEL SECURITY;
ALTER TABLE hosts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS hosts_tenant_isolation ON hosts;
CREATE POLICY hosts_tenant_isolation ON hosts
  USING (tenant_id::text = COALESCE(current_setting('app.tenant_id', true), '')
         OR COALESCE(current_setting('app.tenant_id', true), '') = '')
  WITH CHECK (tenant_id::text = COALESCE(current_setting('app.tenant_id', true), '')
         OR COALESCE(current_setting('app.tenant_id', true), '') = '');

ALTER TABLE metric_samples ENABLE ROW LEVEL SECURITY;
ALTER TABLE metric_samples FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS samples_tenant_isolation ON metric_samples;
CREATE POLICY samples_tenant_isolation ON metric_samples
  USING (tenant_id::text = COALESCE(current_setting('app.tenant_id', true), '')
         OR COALESCE(current_setting('app.tenant_id', true), '') = '')
  WITH CHECK (tenant_id::text = COALESCE(current_setting('app.tenant_id', true), '')
         OR COALESCE(current_setting('app.tenant_id', true), '') = '');

ALTER TABLE incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE incidents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS incidents_tenant_isolation ON incidents;
CREATE POLICY incidents_tenant_isolation ON incidents
  USING (tenant_id::text = COALESCE(current_setting('app.tenant_id', true), '')
         OR COALESCE(current_setting('app.tenant_id', true), '') = '')
  WITH CHECK (tenant_id::text = COALESCE(current_setting('app.tenant_id', true), '')
         OR COALESCE(current_setting('app.tenant_id', true), '') = '');

ALTER TABLE enrollment_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE enrollment_tokens FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS enrollment_tokens_tenant_isolation ON enrollment_tokens;
CREATE POLICY enrollment_tokens_tenant_isolation ON enrollment_tokens
  USING (tenant_id::text = COALESCE(current_setting('app.tenant_id', true), '')
         OR COALESCE(current_setting('app.tenant_id', true), '') = '')
  WITH CHECK (tenant_id::text = COALESCE(current_setting('app.tenant_id', true), '')
         OR COALESCE(current_setting('app.tenant_id', true), '') = '');

ALTER TABLE agent_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_credentials FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS agent_credentials_tenant_isolation ON agent_credentials;
CREATE POLICY agent_credentials_tenant_isolation ON agent_credentials
  USING (tenant_id::text = COALESCE(current_setting('app.tenant_id', true), '')
         OR COALESCE(current_setting('app.tenant_id', true), '') = '')
  WITH CHECK (tenant_id::text = COALESCE(current_setting('app.tenant_id', true), '')
         OR COALESCE(current_setting('app.tenant_id', true), '') = '');
