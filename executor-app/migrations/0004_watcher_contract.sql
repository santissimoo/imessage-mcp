ALTER TABLE watchers ADD COLUMN idempotency_key TEXT;
ALTER TABLE watchers ADD COLUMN extra_targets TEXT NOT NULL DEFAULT '[]';
CREATE UNIQUE INDEX watchers_idempotency_key ON watchers (idempotency_key) WHERE idempotency_key IS NOT NULL;
