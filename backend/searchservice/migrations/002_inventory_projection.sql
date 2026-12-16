BEGIN;
CREATE TABLE inventory_snapshots (
 run_id UUID NOT NULL,
 class_code VARCHAR(4) NOT NULL,
 source_revision INTEGER NOT NULL CHECK(source_revision>0),
 as_of TIMESTAMPTZ NOT NULL,
 index_revision BIGINT NOT NULL DEFAULT 1 CHECK(index_revision>0),
 payload JSONB NOT NULL,
 PRIMARY KEY(run_id,class_code)
);
CREATE UNIQUE INDEX inventory_schedule_date_class ON inventory_snapshots((payload->>'scheduleId'),(payload->>'originDate'),class_code);
CREATE TABLE processed_inventory_events (
 event_id UUID PRIMARY KEY,
 run_id UUID NOT NULL,
 class_code VARCHAR(4),
 source_revision INTEGER NOT NULL CHECK(source_revision>0),
 status TEXT NOT NULL CHECK(status IN ('accepted','stale','legacy')),
 processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE inventory_index_jobs (
 run_id UUID NOT NULL,
 class_code VARCHAR(4) NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
 next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(run_id,class_code),
 FOREIGN KEY(run_id,class_code) REFERENCES inventory_snapshots(run_id,class_code)
);
COMMIT;
