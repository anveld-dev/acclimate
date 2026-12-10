-- Drop unused constraints/indexes left behind by connected learning & drafts, enforce unique
-- promotion revisions per channel, and add retention/expiry sweep indexes.
ALTER TABLE integrations DROP CONSTRAINT IF EXISTS integrations_project_id_id_bundle_id_channel_key;
ALTER TABLE promotions DROP CONSTRAINT IF EXISTS promotions_scope_unique;
DROP INDEX IF EXISTS integration_receipts_version;
DROP INDEX IF EXISTS promotions_history;
CREATE UNIQUE INDEX promotions_history ON promotions (project_id, bundle_id, channel, revision DESC);
CREATE INDEX integration_receipts_received_at ON integration_receipts (received_at);
CREATE INDEX idempotency_expires_at ON idempotency (expires_at);
CREATE INDEX browser_sessions_expires_at ON browser_sessions (expires_at);
