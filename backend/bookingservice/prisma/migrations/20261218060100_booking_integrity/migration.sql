ALTER TABLE bookings ADD CONSTRAINT booking_states CHECK(state IN ('RESERVING','AWAITING_PAYMENT','CONFIRMING','COMPENSATING','REFUND_PENDING','CONFIRMED','CANCELLED','FAILED')),
 ADD CONSTRAINT payment_states CHECK(payment_state IN ('NOT_REQUESTED','PENDING','SUCCEEDED','FAILED','REFUND_PENDING','REFUNDED')),
 ADD CONSTRAINT booking_segment CHECK(from_sequence>0 AND to_sequence>from_sequence AND to_sequence<=200),
 ADD CONSTRAINT booking_class CHECK(class_code IN ('SL','3A','2A','1A','CC','2S','EC','3E')),
 ADD CONSTRAINT booking_amount CHECK(amount_paise IS NULL OR amount_paise>0),
 ADD CONSTRAINT booking_revision CHECK(revision>0 AND attempts>=0),
 ADD CONSTRAINT booking_passengers CHECK(jsonb_typeof(passengers)='array' AND jsonb_array_length(passengers) BETWEEN 1 AND 6),
 ADD CONSTRAINT confirmed_payment CHECK(state NOT IN ('CONFIRMING','CONFIRMED') OR (payment_state='SUCCEEDED' AND amount_paise IS NOT NULL AND seats IS NOT NULL));
CREATE UNIQUE INDEX bookings_payment_reference_key ON bookings(payment_reference);
ALTER TABLE booking_outbox_events ADD CONSTRAINT booking_outbox_attempts CHECK(attempts>=0);
CREATE FUNCTION booking_transition_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Booking transitions are append only'; END;
$$;
CREATE TRIGGER booking_transition_no_update BEFORE UPDATE OR DELETE ON booking_transitions FOR EACH ROW EXECUTE FUNCTION booking_transition_immutable();
