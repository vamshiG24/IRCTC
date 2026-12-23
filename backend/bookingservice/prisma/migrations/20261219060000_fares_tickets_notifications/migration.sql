ALTER TABLE bookings ADD COLUMN pnr VARCHAR(10);
CREATE UNIQUE INDEX bookings_pnr_key ON bookings(pnr);
CREATE SEQUENCE booking_pnr_sequence START WITH 1000000000 MAXVALUE 9999999999 NO CYCLE;
ALTER TABLE bookings ADD CONSTRAINT booking_pnr_format CHECK(pnr IS NULL OR pnr ~ '^[0-9]{10}$');
CREATE TABLE fare_rules (
 id UUID PRIMARY KEY, class_code VARCHAR(4) NOT NULL,
 base_paise INTEGER NOT NULL CHECK(base_paise>=0), per_km_paise INTEGER NOT NULL CHECK(per_km_paise>=0),
 minimum_paise INTEGER NOT NULL CHECK(minimum_paise>=100), tax_basis_points INTEGER NOT NULL CHECK(tax_basis_points BETWEEN 0 AND 10000),
 effective_from TIMESTAMPTZ(3) NOT NULL, created_by UUID NOT NULL, created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX fare_rules_class_code_effective_from_key ON fare_rules(class_code,effective_from);
CREATE TABLE booking_notification_jobs (
 id UUID PRIMARY KEY, booking_id UUID NOT NULL REFERENCES bookings(id), user_id UUID NOT NULL,
 type VARCHAR(60) NOT NULL, payload JSONB NOT NULL, completed_at TIMESTAMPTZ(3),
 next_attempt_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, attempts INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX booking_notification_jobs_booking_id_type_key ON booking_notification_jobs(booking_id,type);
CREATE INDEX booking_notification_jobs_pending_idx ON booking_notification_jobs(next_attempt_at) WHERE completed_at IS NULL;
