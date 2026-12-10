-- Fingerprint-only receipts came from connected learning, which 0018 removed.
-- Dropping legacy_fingerprint also drops the request/fingerprint check.
ALTER TABLE durable_commands
    DROP COLUMN legacy_fingerprint,
    DROP COLUMN legacy_normalized,
    ALTER COLUMN request SET NOT NULL;

-- Connected learning keyed receipts by domain IDs shared across callers. The
-- remaining learning commands use per-caller Idempotency-Key values, so the
-- primary key already scopes them; this index turned a second caller's reuse
-- of a key into a unique violation.
DROP INDEX durable_learning_domain_keys;
