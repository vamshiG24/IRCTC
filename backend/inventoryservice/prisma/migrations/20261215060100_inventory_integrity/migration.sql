CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE catalog_entities ADD CONSTRAINT catalog_entity_type CHECK(entity_type IN ('STATION','TRAIN','SCHEDULE')), ADD CONSTRAINT catalog_revision_positive CHECK(source_revision>0);
ALTER TABLE processed_events ADD CONSTRAINT processed_status CHECK(status IN ('accepted','stale','ignored')), ADD CONSTRAINT processed_revision_positive CHECK(entity_revision>0);
ALTER TABLE inventory_jobs ADD CONSTRAINT job_attempts_positive CHECK(attempts>=0);
ALTER TABLE train_runs ADD CONSTRAINT run_revision_positive CHECK(revision>0 AND schedule_version>0), ADD CONSTRAINT run_chronology CHECK(arrival_at>=departure_at);
ALTER TABLE run_stops ADD CONSTRAINT stop_sequence_positive CHECK(sequence>0 AND distance_meters>=0), ADD CONSTRAINT stop_chronology CHECK(arrival_at IS NULL OR departure_at IS NULL OR departure_at>=arrival_at);
ALTER TABLE run_coaches ADD CONSTRAINT coach_position_positive CHECK(position>0), ADD CONSTRAINT coach_class CHECK(class_code IN ('SL','3A','2A','1A','CC','2S','EC','3E'));
ALTER TABLE seat_allocations ADD CONSTRAINT allocation_segment CHECK(from_sequence>0 AND to_sequence>from_sequence), ADD CONSTRAINT held_expiry_required CHECK(status<>'HELD' OR expires_at IS NOT NULL),
 ADD CONSTRAINT allocation_from_stop FOREIGN KEY(run_id,from_sequence) REFERENCES run_stops(run_id,sequence) ON DELETE RESTRICT,
 ADD CONSTRAINT allocation_to_stop FOREIGN KEY(run_id,to_sequence) REFERENCES run_stops(run_id,sequence) ON DELETE RESTRICT;
-- Half-open route intervals permit A->B and B->C but reject overlap on one seat.
ALTER TABLE seat_allocations ADD CONSTRAINT no_overlapping_active_seat_allocations
 EXCLUDE USING gist(seat_id WITH =, int4range(from_sequence,to_sequence,'[)') WITH &&) WHERE(status IN ('HELD','BOOKED'));
ALTER TABLE inventory_outbox_events ADD CONSTRAINT outbox_revision_positive CHECK(revision>0 AND attempts>=0);
CREATE FUNCTION validate_inventory_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_status "RunStatus";
BEGIN
 IF NEW.status IN ('HELD','BOOKED') THEN
  SELECT status INTO current_status FROM train_runs WHERE id=NEW.run_id FOR UPDATE;
  IF current_status<>'OPEN' THEN RAISE EXCEPTION 'Train run is not open'; END IF;
  IF NOT EXISTS(SELECT 1 FROM seat_inventory WHERE run_id=NEW.run_id AND id=NEW.seat_id AND is_bookable) THEN
   RAISE EXCEPTION 'Seat is not bookable for this run';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM run_stops WHERE run_id=NEW.run_id AND sequence=NEW.from_sequence AND departure_at IS NOT NULL)
    OR NOT EXISTS(SELECT 1 FROM run_stops WHERE run_id=NEW.run_id AND sequence=NEW.to_sequence AND arrival_at IS NOT NULL) THEN
   RAISE EXCEPTION 'Invalid allocation stops';
  END IF;
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER inventory_allocation_guard BEFORE INSERT OR UPDATE ON seat_allocations FOR EACH ROW EXECUTE FUNCTION validate_inventory_allocation();
CREATE FUNCTION inventory_audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Inventory audit records are append only'; END;
$$;
CREATE TRIGGER inventory_audit_no_update BEFORE UPDATE OR DELETE ON inventory_audit_logs FOR EACH ROW EXECUTE FUNCTION inventory_audit_immutable();
