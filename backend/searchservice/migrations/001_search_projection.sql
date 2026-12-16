BEGIN;
CREATE TABLE catalog_entities (
 entity_type TEXT NOT NULL CHECK(entity_type IN ('STATION','TRAIN','ROUTE','SCHEDULE','COACH_TYPE','TRAIN_COMPOSITION')),
 entity_id UUID NOT NULL,
 source_revision INTEGER NOT NULL CHECK(source_revision>0),
 index_revision BIGINT NOT NULL DEFAULT 1 CHECK(index_revision>0),
 payload JSONB NOT NULL CHECK(jsonb_typeof(payload)='object'),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(entity_type,entity_id)
);
CREATE TABLE processed_events (
 event_id UUID PRIMARY KEY,
 entity_type TEXT NOT NULL,
 entity_id UUID NOT NULL,
 entity_revision INTEGER NOT NULL CHECK(entity_revision>0),
 status TEXT NOT NULL CHECK(status IN ('accepted','stale')),
 processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE index_jobs (
 entity_type TEXT NOT NULL,
 entity_id UUID NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
 next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(entity_type,entity_id),
 FOREIGN KEY(entity_type,entity_id) REFERENCES catalog_entities(entity_type,entity_id) ON DELETE RESTRICT
);
CREATE INDEX index_jobs_pending ON index_jobs(next_attempt_at,created_at);
CREATE TABLE schedule_dependencies (
 owner_type TEXT NOT NULL DEFAULT 'SCHEDULE' CHECK(owner_type='SCHEDULE'),
 schedule_id UUID NOT NULL,
 dependency_type TEXT NOT NULL CHECK(dependency_type IN ('STATION','TRAIN')),
 dependency_id UUID NOT NULL,
 PRIMARY KEY(schedule_id,dependency_type,dependency_id),
 FOREIGN KEY(owner_type,schedule_id) REFERENCES catalog_entities(entity_type,entity_id) ON DELETE RESTRICT,
 FOREIGN KEY(dependency_type,dependency_id) REFERENCES catalog_entities(entity_type,entity_id) ON DELETE RESTRICT
);
CREATE INDEX schedule_dependencies_lookup ON schedule_dependencies(dependency_type,dependency_id);
CREATE TABLE search_metadata (
 key TEXT PRIMARY KEY,
 value JSONB NOT NULL,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
COMMIT;
