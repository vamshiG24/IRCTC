BEGIN;
-- Child-only aggregate edits explicitly request the next parent revision.
-- Arbitrary revision overrides are still ignored.
CREATE OR REPLACE FUNCTION admin_bump_revision() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY['revision', 'updated_at']) IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['revision', 'updated_at']) THEN
    NEW.revision := OLD.revision + 1;
  ELSIF TG_TABLE_NAME IN ('routes', 'coach_types', 'train_compositions', 'train_schedules')
    AND NEW.revision = OLD.revision + 1 THEN
    NEW.revision := OLD.revision + 1;
  ELSE NEW.revision := OLD.revision;
  END IF;
  RETURN NEW;
END $$;
COMMIT;
