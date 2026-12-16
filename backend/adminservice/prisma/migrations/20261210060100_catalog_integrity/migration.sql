BEGIN;

-- Row-level invariants that Prisma's schema language cannot express.
ALTER TABLE stations ADD CONSTRAINT station_values CHECK
  (code ~ '^[A-Z0-9]{2,10}$' AND btrim(name) <> '' AND btrim(city) <> '' AND btrim(state) <> '' AND revision > 0);
ALTER TABLE trains ADD CONSTRAINT train_values CHECK
  (train_number ~ '^[0-9]{1,10}$' AND btrim(name) <> '' AND revision > 0);
ALTER TABLE routes ADD CONSTRAINT route_values CHECK
  (btrim(route_code) <> '' AND btrim(name) <> '' AND version > 0 AND revision > 0);
ALTER TABLE route_stops ADD CONSTRAINT route_stop_values CHECK
  (stop_sequence > 0 AND distance_from_origin_meters >= 0);
ALTER TABLE coach_types ADD CONSTRAINT coach_type_values CHECK
  (btrim(code) <> '' AND btrim(name) <> '' AND layout_version > 0 AND revision > 0);
ALTER TABLE coach_seat_templates ADD CONSTRAINT coach_seat_values CHECK (btrim(seat_number) <> '');
ALTER TABLE train_compositions ADD CONSTRAINT composition_values CHECK (version > 0 AND revision > 0);
ALTER TABLE train_composition_coaches ADD CONSTRAINT composition_coach_values CHECK
  (coach_code ~ '^[A-Z][A-Z0-9]{0,9}$' AND position > 0);

CREATE FUNCTION admin_valid_weekdays(days "Weekday"[]) RETURNS BOOLEAN
LANGUAGE SQL IMMUTABLE STRICT AS $$
  SELECT array_ndims(days) = 1 AND cardinality(days) BETWEEN 1 AND 7
    AND (SELECT count(DISTINCT day) = cardinality(days) FROM unnest(days) AS day)
$$;
ALTER TABLE train_schedules ADD CONSTRAINT schedule_values CHECK
  (version > 0 AND revision > 0 AND admin_valid_weekdays(running_days)
    AND (valid_until IS NULL OR valid_until >= valid_from));
ALTER TABLE train_stop_timings ADD CONSTRAINT stop_timing_values CHECK
  ((arrival_offset_minutes IS NOT NULL OR departure_offset_minutes IS NOT NULL)
    AND (arrival_offset_minutes IS NULL OR arrival_offset_minutes >= 0)
    AND (departure_offset_minutes IS NULL OR departure_offset_minutes >= 0)
    AND (arrival_offset_minutes IS NULL OR departure_offset_minutes IS NULL
      OR departure_offset_minutes >= arrival_offset_minutes));
ALTER TABLE admin_outbox_events ADD CONSTRAINT outbox_values CHECK
  (entity_version > 0 AND schema_version > 0 AND attempts >= 0 AND btrim(event_type) <> ''
    AND jsonb_typeof(payload) = 'object');
ALTER TABLE admin_audit_logs ADD CONSTRAINT audit_changes_object CHECK (jsonb_typeof(changes) = 'object');

CREATE FUNCTION admin_validate_timezone() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.timezone) THEN
    RAISE EXCEPTION 'Unknown station timezone' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_station_timezone BEFORE INSERT OR UPDATE ON stations
FOR EACH ROW EXECUTE FUNCTION admin_validate_timezone();

-- Published configuration identities and their child rows remain stable.
-- Only lifecycle status, revision, and modification timestamp may change.
CREATE FUNCTION admin_guard_version() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'Published or archived configuration cannot be deleted' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status <> 'DRAFT' THEN
    IF (to_jsonb(NEW) - ARRAY['status', 'revision', 'updated_at'])
       IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'revision', 'updated_at'])
      OR (OLD.status = 'PUBLISHED' AND NEW.status NOT IN ('PUBLISHED', 'ARCHIVED'))
      OR (OLD.status = 'ARCHIVED' AND NEW.status <> 'ARCHIVED') THEN
      RAISE EXCEPTION 'Create a new version instead of modifying published configuration' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_guard_route_version BEFORE UPDATE OR DELETE ON routes
FOR EACH ROW EXECUTE FUNCTION admin_guard_version();
CREATE TRIGGER a_guard_coach_version BEFORE UPDATE OR DELETE ON coach_types
FOR EACH ROW EXECUTE FUNCTION admin_guard_version();
CREATE TRIGGER a_guard_composition_version BEFORE UPDATE OR DELETE ON train_compositions
FOR EACH ROW EXECUTE FUNCTION admin_guard_version();
CREATE TRIGGER a_guard_schedule_version BEFORE UPDATE OR DELETE ON train_schedules
FOR EACH ROW EXECUTE FUNCTION admin_guard_version();

CREATE FUNCTION admin_guard_child() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  old_parent UUID;
  new_parent UUID;
  parent_id UUID;
  parent_status TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN old_parent := (to_jsonb(OLD)->>TG_ARGV[1])::UUID; END IF;
  IF TG_OP <> 'DELETE' THEN new_parent := (to_jsonb(NEW)->>TG_ARGV[1])::UUID; END IF;
  FOR parent_id IN SELECT DISTINCT value FROM unnest(ARRAY[old_parent, new_parent]) AS value WHERE value IS NOT NULL ORDER BY value LOOP
    EXECUTE format('SELECT status::text FROM %I.%I WHERE id = $1 FOR UPDATE', TG_TABLE_SCHEMA, TG_ARGV[0])
      INTO parent_status USING parent_id;
    IF parent_status IS NOT NULL AND parent_status <> 'DRAFT' THEN
      RAISE EXCEPTION 'Child rows of published or archived configuration are immutable' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_route_stop BEFORE INSERT OR UPDATE OR DELETE ON route_stops
FOR EACH ROW EXECUTE FUNCTION admin_guard_child('routes', 'route_id');
CREATE TRIGGER guard_coach_seat BEFORE INSERT OR UPDATE OR DELETE ON coach_seat_templates
FOR EACH ROW EXECUTE FUNCTION admin_guard_child('coach_types', 'coach_type_id');
CREATE TRIGGER guard_composition_coach BEFORE INSERT OR UPDATE OR DELETE ON train_composition_coaches
FOR EACH ROW EXECUTE FUNCTION admin_guard_child('train_compositions', 'composition_id');
CREATE TRIGGER guard_stop_timing BEFORE INSERT OR UPDATE OR DELETE ON train_stop_timings
FOR EACH ROW EXECUTE FUNCTION admin_guard_child('train_schedules', 'schedule_id');

-- Checking at most one week is sufficient for repeating weekday schedules.
CREATE FUNCTION admin_operating_days_overlap(a_from DATE, a_until DATE, a_days "Weekday"[],
  b_from DATE, b_until DATE, b_days "Weekday"[]) RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM generate_series(0,
      LEAST(6, COALESCE(LEAST(a_until, b_until) - GREATEST(a_from, b_from), 6))) AS day_offset
    WHERE (enum_range(NULL::"Weekday"))[extract(isodow FROM (GREATEST(a_from, b_from) + day_offset))::INTEGER] = ANY(a_days)
      AND (enum_range(NULL::"Weekday"))[extract(isodow FROM (GREATEST(a_from, b_from) + day_offset))::INTEGER] = ANY(b_days)
  )
$$;

-- Validate complete aggregates when a draft is published, not while it is edited.
CREATE FUNCTION admin_validate_publication() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  item_count INTEGER;
  min_sequence INTEGER;
  max_sequence INTEGER;
  stop_row RECORD;
  previous_departure INTEGER := 0;
BEGIN
  IF NEW.status <> 'PUBLISHED' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'PUBLISHED' THEN RETURN NEW; END IF;
  END IF;
  IF TG_TABLE_NAME = 'routes' THEN
    SELECT count(*), min(stop_sequence), max(stop_sequence) INTO item_count, min_sequence, max_sequence
      FROM route_stops WHERE route_id = NEW.id;
    IF item_count < 2 OR min_sequence <> 1 OR max_sequence <> item_count THEN
      RAISE EXCEPTION 'A published route needs at least two consecutive stops starting at one' USING ERRCODE = '23514';
    END IF;
    IF (SELECT distance_from_origin_meters FROM route_stops WHERE route_id = NEW.id AND stop_sequence = 1) <> 0
      OR EXISTS (SELECT 1 FROM (
        SELECT distance_from_origin_meters AS distance,
          lag(distance_from_origin_meters) OVER (ORDER BY stop_sequence) AS previous
        FROM route_stops WHERE route_id = NEW.id
      ) AS ordered WHERE distance < previous) THEN
      RAISE EXCEPTION 'Route distance must start at zero and never decrease' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'coach_types' THEN
    IF NOT EXISTS (SELECT 1 FROM coach_seat_templates WHERE coach_type_id = NEW.id AND is_bookable) THEN
      RAISE EXCEPTION 'A published coach layout needs bookable seats' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'train_compositions' THEN
    SELECT count(*), min(position), max(position) INTO item_count, min_sequence, max_sequence
      FROM train_composition_coaches WHERE composition_id = NEW.id;
    IF item_count < 1 OR min_sequence <> 1 OR max_sequence <> item_count THEN
      RAISE EXCEPTION 'A published composition needs consecutive coach positions starting at one' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM train_composition_coaches c JOIN coach_types t ON t.id = c.coach_type_id
      WHERE c.composition_id = NEW.id AND t.status <> 'PUBLISHED') THEN
      RAISE EXCEPTION 'Publish coach layouts before publishing a composition' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'train_schedules' THEN
    -- Serialize publication for one train so concurrent drafts cannot overlap.
    PERFORM 1 FROM trains WHERE id = NEW.train_id FOR UPDATE;
    IF NOT EXISTS (SELECT 1 FROM trains WHERE id = NEW.train_id AND status = 'ACTIVE')
      OR NOT EXISTS (SELECT 1 FROM routes WHERE id = NEW.route_id AND status = 'PUBLISHED')
      OR NOT EXISTS (SELECT 1 FROM train_compositions WHERE id = NEW.composition_id AND status = 'PUBLISHED') THEN
      RAISE EXCEPTION 'A schedule needs an active train and published route and composition' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM train_schedules s WHERE s.train_id = NEW.train_id AND s.id <> NEW.id AND s.status = 'PUBLISHED'
      AND s.running_days && NEW.running_days
      AND admin_operating_days_overlap(s.valid_from, s.valid_until, s.running_days,
        NEW.valid_from, NEW.valid_until, NEW.running_days)) THEN
      RAISE EXCEPTION 'Published schedules for one train cannot overlap on operating days' USING ERRCODE = '23514';
    END IF;
    SELECT count(*) INTO item_count FROM route_stops WHERE route_id = NEW.route_id;
    IF item_count <> (SELECT count(*) FROM train_stop_timings WHERE schedule_id = NEW.id) THEN
      RAISE EXCEPTION 'A schedule needs timing for every route stop' USING ERRCODE = '23514';
    END IF;
    FOR stop_row IN SELECT r.stop_sequence, t.arrival_offset_minutes AS arrival, t.departure_offset_minutes AS departure
      FROM train_stop_timings t JOIN route_stops r ON r.id = t.route_stop_id
      WHERE t.schedule_id = NEW.id ORDER BY r.stop_sequence LOOP
      IF stop_row.stop_sequence = 1 THEN
        IF stop_row.arrival IS NOT NULL OR stop_row.departure IS DISTINCT FROM 0 THEN
          RAISE EXCEPTION 'Origin needs departure offset zero and no arrival' USING ERRCODE = '23514';
        END IF;
      ELSE
        IF stop_row.arrival IS NULL OR stop_row.arrival < previous_departure
          OR (stop_row.stop_sequence = item_count AND stop_row.departure IS NOT NULL)
          OR (stop_row.stop_sequence < item_count AND stop_row.departure IS NULL) THEN
          RAISE EXCEPTION 'Stop timings must be chronological with valid endpoint times' USING ERRCODE = '23514';
        END IF;
      END IF;
      previous_departure := COALESCE(stop_row.departure, stop_row.arrival);
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER b_validate_route_publication BEFORE INSERT OR UPDATE ON routes
FOR EACH ROW EXECUTE FUNCTION admin_validate_publication();
CREATE TRIGGER b_validate_coach_publication BEFORE INSERT OR UPDATE ON coach_types
FOR EACH ROW EXECUTE FUNCTION admin_validate_publication();
CREATE TRIGGER b_validate_composition_publication BEFORE INSERT OR UPDATE ON train_compositions
FOR EACH ROW EXECUTE FUNCTION admin_validate_publication();
CREATE TRIGGER b_validate_schedule_publication BEFORE INSERT OR UPDATE ON train_schedules
FOR EACH ROW EXECUTE FUNCTION admin_validate_publication();

CREATE FUNCTION admin_guard_audit_log() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Admin audit logs are append-only' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER guard_audit_log BEFORE UPDATE OR DELETE ON admin_audit_logs
FOR EACH ROW EXECUTE FUNCTION admin_guard_audit_log();

-- A Kafka entity revision is separate from its immutable configuration version.
CREATE FUNCTION admin_bump_revision() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY['revision', 'updated_at']) IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['revision', 'updated_at']) THEN
    NEW.revision := OLD.revision + 1;
  ELSE NEW.revision := OLD.revision;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER c_revision_station BEFORE UPDATE ON stations FOR EACH ROW EXECUTE FUNCTION admin_bump_revision();
CREATE TRIGGER c_revision_train BEFORE UPDATE ON trains FOR EACH ROW EXECUTE FUNCTION admin_bump_revision();
CREATE TRIGGER c_revision_route BEFORE UPDATE ON routes FOR EACH ROW EXECUTE FUNCTION admin_bump_revision();
CREATE TRIGGER c_revision_coach BEFORE UPDATE ON coach_types FOR EACH ROW EXECUTE FUNCTION admin_bump_revision();
CREATE TRIGGER c_revision_composition BEFORE UPDATE ON train_compositions FOR EACH ROW EXECUTE FUNCTION admin_bump_revision();
CREATE TRIGGER c_revision_schedule BEFORE UPDATE ON train_schedules FOR EACH ROW EXECUTE FUNCTION admin_bump_revision();

COMMIT;
