-- Indexes for queries that run on every request or every few seconds.
-- Plain CREATE INDEX (not CONCURRENTLY: migrations run as one multi-statement
-- query) briefly blocks writes to each table while it builds; run this
-- migration before agents start sending telemetry, or in a quiet window.

-- Every telemetry batch looks up its agent credential by hash.
CREATE INDEX IF NOT EXISTS agent_credentials_hash_idx ON agent_credentials (credential_hash);

-- Every authenticated request reads the caller's memberships by user, and
-- issuing tokens prunes and counts a user's refresh tokens. The primary key
-- (tenant_id, user_id) cannot serve a lookup by user_id alone.
CREATE INDEX IF NOT EXISTS tenant_memberships_user_idx ON tenant_memberships (user_id);
CREATE INDEX IF NOT EXISTS refresh_tokens_user_idx ON refresh_tokens (user_id);

-- metric_samples.batch_id references metric_batches: without an index every
-- batch deleted by retention or tenant purge scans all samples, as does the
-- "batch has no samples left" check.
CREATE INDEX IF NOT EXISTS samples_batch_idx ON metric_samples (batch_id);

-- Latest value per host and metric (fleet view, alert evaluation): one
-- index probe each instead of sorting the tenant's whole history.
CREATE INDEX IF NOT EXISTS samples_host_metric_time_idx
  ON metric_samples (tenant_id, host_id, name, observed_at DESC);
