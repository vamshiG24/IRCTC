CREATE TABLE inventory_holds (
 booking_id UUID PRIMARY KEY,user_id UUID NOT NULL,run_id UUID REFERENCES train_runs(id),request_hash VARCHAR(64),
 status VARCHAR(20) NOT NULL CHECK(status IN ('HELD','CONFIRMED','RELEASED','EXPIRED','REJECTED')),
 expires_at TIMESTAMPTZ(3),snapshot JSONB,created_at TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
 CHECK(status<>'HELD' OR (expires_at IS NOT NULL AND run_id IS NOT NULL AND snapshot IS NOT NULL))
);
CREATE INDEX inventory_holds_run_id_status_expires_at_idx ON inventory_holds(run_id,status,expires_at);
CREATE INDEX seat_allocations_booking_id_idx ON seat_allocations(booking_id);
