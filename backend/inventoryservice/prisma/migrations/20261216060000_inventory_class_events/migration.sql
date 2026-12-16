ALTER TABLE inventory_outbox_events ADD COLUMN class_code VARCHAR(4) NOT NULL DEFAULT 'ALL';
DROP INDEX inventory_outbox_events_run_id_revision_key;
CREATE UNIQUE INDEX inventory_outbox_events_run_id_revision_class_code_key ON inventory_outbox_events(run_id,revision,class_code);
