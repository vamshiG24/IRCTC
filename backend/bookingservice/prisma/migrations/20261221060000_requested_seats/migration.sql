ALTER TABLE bookings ADD COLUMN requested_seat_ids UUID[] NOT NULL DEFAULT '{}';
ALTER TABLE bookings ADD CONSTRAINT bookings_requested_seat_count CHECK (
  cardinality(requested_seat_ids) = 0 OR
  (cardinality(requested_seat_ids) = jsonb_array_length(passengers) AND cardinality(requested_seat_ids) BETWEEN 1 AND 6)
);
