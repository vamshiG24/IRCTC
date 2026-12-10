CREATE TABLE processed_events (
  event_id UUID PRIMARY KEY,
  event_type TEXT,
  status TEXT NOT NULL CHECK (status IN ('processing', 'sent', 'expired', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_owner UUID,
  lease_until TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((status = 'processing' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL)
    OR (status <> 'processing' AND lease_owner IS NULL AND lease_until IS NULL)),
  CHECK ((status IN ('sent', 'expired') AND processed_at IS NOT NULL)
    OR (status IN ('processing', 'failed') AND processed_at IS NULL))
);
CREATE INDEX processed_events_pending_lease ON processed_events (lease_until) WHERE status = 'processing';
