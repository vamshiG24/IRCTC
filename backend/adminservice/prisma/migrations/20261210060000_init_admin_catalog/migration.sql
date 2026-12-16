BEGIN;
-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "PublicationStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "TrainStatus" AS ENUM ('ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "TrainType" AS ENUM ('EXPRESS', 'SUPERFAST', 'PASSENGER', 'INTERCITY', 'SUBURBAN', 'OTHER');

-- CreateEnum
CREATE TYPE "Weekday" AS ENUM ('MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY');

-- CreateEnum
CREATE TYPE "ServiceClass" AS ENUM ('SL', '3A', '2A', '1A', 'CC', '2S', 'EC', '3E');

-- CreateEnum
CREATE TYPE "SeatType" AS ENUM ('LOWER', 'MIDDLE', 'UPPER', 'SIDE_LOWER', 'SIDE_UPPER', 'SEAT');

-- CreateEnum
CREATE TYPE "AdminEntityType" AS ENUM ('STATION', 'TRAIN', 'ROUTE', 'SCHEDULE', 'COACH_TYPE', 'TRAIN_COMPOSITION');

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('CREATE', 'UPDATE', 'PUBLISH', 'ARCHIVE', 'DEACTIVATE', 'DELETE');

-- CreateTable
CREATE TABLE "stations" (
    "id" UUID NOT NULL,
    "code" VARCHAR(10) NOT NULL,
    "name" VARCHAR(150) NOT NULL,
    "city" VARCHAR(100) NOT NULL,
    "state" VARCHAR(100) NOT NULL,
    "timezone" VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "stations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trains" (
    "id" UUID NOT NULL,
    "train_number" VARCHAR(10) NOT NULL,
    "name" VARCHAR(150) NOT NULL,
    "train_type" "TrainType" NOT NULL,
    "status" "TrainStatus" NOT NULL DEFAULT 'ACTIVE',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "trains_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "routes" (
    "id" UUID NOT NULL,
    "route_code" VARCHAR(40) NOT NULL,
    "name" VARCHAR(150) NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "PublicationStatus" NOT NULL DEFAULT 'DRAFT',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "routes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "route_stops" (
    "id" UUID NOT NULL,
    "route_id" UUID NOT NULL,
    "station_id" UUID NOT NULL,
    "stop_sequence" INTEGER NOT NULL,
    "distance_from_origin_meters" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "route_stops_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "train_schedules" (
    "id" UUID NOT NULL,
    "train_id" UUID NOT NULL,
    "route_id" UUID NOT NULL,
    "composition_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "running_days" "Weekday"[],
    "origin_departure_time" TIME(0) NOT NULL,
    "valid_from" DATE NOT NULL,
    "valid_until" DATE,
    "status" "PublicationStatus" NOT NULL DEFAULT 'DRAFT',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "train_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "train_stop_timings" (
    "id" UUID NOT NULL,
    "schedule_id" UUID NOT NULL,
    "route_id" UUID NOT NULL,
    "route_stop_id" UUID NOT NULL,
    "arrival_offset_minutes" INTEGER,
    "departure_offset_minutes" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "train_stop_timings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "coach_types" (
    "id" UUID NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "class_code" "ServiceClass" NOT NULL,
    "layout_version" INTEGER NOT NULL,
    "status" "PublicationStatus" NOT NULL DEFAULT 'DRAFT',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "coach_types_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "coach_seat_templates" (
    "id" UUID NOT NULL,
    "coach_type_id" UUID NOT NULL,
    "seat_number" VARCHAR(10) NOT NULL,
    "seat_type" "SeatType" NOT NULL,
    "is_bookable" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "coach_seat_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "train_compositions" (
    "id" UUID NOT NULL,
    "train_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "PublicationStatus" NOT NULL DEFAULT 'DRAFT',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "train_compositions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "train_composition_coaches" (
    "id" UUID NOT NULL,
    "composition_id" UUID NOT NULL,
    "coach_type_id" UUID NOT NULL,
    "coach_code" VARCHAR(10) NOT NULL,
    "position" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "train_composition_coaches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_outbox_events" (
    "event_id" UUID NOT NULL,
    "entity_type" "AdminEntityType" NOT NULL,
    "entity_id" UUID NOT NULL,
    "entity_version" INTEGER NOT NULL,
    "event_type" VARCHAR(100) NOT NULL,
    "schema_version" INTEGER NOT NULL DEFAULT 1,
    "payload" JSONB NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_outbox_events_pkey" PRIMARY KEY ("event_id")
);

-- CreateTable
CREATE TABLE "admin_audit_logs" (
    "id" UUID NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "request_id" UUID,
    "action" "AuditAction" NOT NULL,
    "entity_type" "AdminEntityType" NOT NULL,
    "entity_id" UUID NOT NULL,
    "changes" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stations_code_key" ON "stations"("code");

-- CreateIndex
CREATE INDEX "stations_city_is_active_idx" ON "stations"("city", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX "trains_train_number_key" ON "trains"("train_number");

-- CreateIndex
CREATE INDEX "trains_status_idx" ON "trains"("status");

-- CreateIndex
CREATE INDEX "routes_status_idx" ON "routes"("status");

-- CreateIndex
CREATE UNIQUE INDEX "routes_route_code_version_key" ON "routes"("route_code", "version");

-- CreateIndex
CREATE INDEX "route_stops_station_id_idx" ON "route_stops"("station_id");

-- CreateIndex
CREATE UNIQUE INDEX "route_stops_route_id_stop_sequence_key" ON "route_stops"("route_id", "stop_sequence");

-- CreateIndex
CREATE UNIQUE INDEX "route_stops_id_route_id_key" ON "route_stops"("id", "route_id");

-- CreateIndex
CREATE INDEX "train_schedules_route_id_idx" ON "train_schedules"("route_id");

-- CreateIndex
CREATE INDEX "train_schedules_composition_id_train_id_idx" ON "train_schedules"("composition_id", "train_id");

-- CreateIndex
CREATE INDEX "train_schedules_status_valid_from_valid_until_idx" ON "train_schedules"("status", "valid_from", "valid_until");

-- CreateIndex
CREATE UNIQUE INDEX "train_schedules_train_id_version_key" ON "train_schedules"("train_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "train_schedules_id_route_id_key" ON "train_schedules"("id", "route_id");

-- CreateIndex
CREATE INDEX "train_stop_timings_schedule_id_route_id_idx" ON "train_stop_timings"("schedule_id", "route_id");

-- CreateIndex
CREATE INDEX "train_stop_timings_route_stop_id_route_id_idx" ON "train_stop_timings"("route_stop_id", "route_id");

-- CreateIndex
CREATE UNIQUE INDEX "train_stop_timings_schedule_id_route_stop_id_key" ON "train_stop_timings"("schedule_id", "route_stop_id");

-- CreateIndex
CREATE INDEX "coach_types_class_code_status_idx" ON "coach_types"("class_code", "status");

-- CreateIndex
CREATE UNIQUE INDEX "coach_types_code_layout_version_key" ON "coach_types"("code", "layout_version");

-- CreateIndex
CREATE UNIQUE INDEX "coach_seat_templates_coach_type_id_seat_number_key" ON "coach_seat_templates"("coach_type_id", "seat_number");

-- CreateIndex
CREATE INDEX "train_compositions_status_idx" ON "train_compositions"("status");

-- CreateIndex
CREATE UNIQUE INDEX "train_compositions_train_id_version_key" ON "train_compositions"("train_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "train_compositions_id_train_id_key" ON "train_compositions"("id", "train_id");

-- CreateIndex
CREATE INDEX "train_composition_coaches_coach_type_id_idx" ON "train_composition_coaches"("coach_type_id");

-- CreateIndex
CREATE UNIQUE INDEX "train_composition_coaches_composition_id_coach_code_key" ON "train_composition_coaches"("composition_id", "coach_code");

-- CreateIndex
CREATE UNIQUE INDEX "train_composition_coaches_composition_id_position_key" ON "train_composition_coaches"("composition_id", "position");

-- CreateIndex
CREATE INDEX "admin_outbox_events_published_at_next_attempt_at_occurred_a_idx" ON "admin_outbox_events"("published_at", "next_attempt_at", "occurred_at");

-- CreateIndex
CREATE UNIQUE INDEX "admin_outbox_events_entity_type_entity_id_entity_version_key" ON "admin_outbox_events"("entity_type", "entity_id", "entity_version");

-- CreateIndex
CREATE INDEX "admin_audit_logs_entity_type_entity_id_created_at_idx" ON "admin_audit_logs"("entity_type", "entity_id", "created_at");

-- CreateIndex
CREATE INDEX "admin_audit_logs_actor_user_id_created_at_idx" ON "admin_audit_logs"("actor_user_id", "created_at");

-- AddForeignKey
ALTER TABLE "route_stops" ADD CONSTRAINT "route_stops_route_id_fkey" FOREIGN KEY ("route_id") REFERENCES "routes"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "route_stops" ADD CONSTRAINT "route_stops_station_id_fkey" FOREIGN KEY ("station_id") REFERENCES "stations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "train_schedules" ADD CONSTRAINT "train_schedules_train_id_fkey" FOREIGN KEY ("train_id") REFERENCES "trains"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "train_schedules" ADD CONSTRAINT "train_schedules_route_id_fkey" FOREIGN KEY ("route_id") REFERENCES "routes"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "train_schedules" ADD CONSTRAINT "train_schedules_composition_id_train_id_fkey" FOREIGN KEY ("composition_id", "train_id") REFERENCES "train_compositions"("id", "train_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "train_stop_timings" ADD CONSTRAINT "train_stop_timings_schedule_id_route_id_fkey" FOREIGN KEY ("schedule_id", "route_id") REFERENCES "train_schedules"("id", "route_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "train_stop_timings" ADD CONSTRAINT "train_stop_timings_route_stop_id_route_id_fkey" FOREIGN KEY ("route_stop_id", "route_id") REFERENCES "route_stops"("id", "route_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "coach_seat_templates" ADD CONSTRAINT "coach_seat_templates_coach_type_id_fkey" FOREIGN KEY ("coach_type_id") REFERENCES "coach_types"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "train_compositions" ADD CONSTRAINT "train_compositions_train_id_fkey" FOREIGN KEY ("train_id") REFERENCES "trains"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "train_composition_coaches" ADD CONSTRAINT "train_composition_coaches_composition_id_fkey" FOREIGN KEY ("composition_id") REFERENCES "train_compositions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "train_composition_coaches" ADD CONSTRAINT "train_composition_coaches_coach_type_id_fkey" FOREIGN KEY ("coach_type_id") REFERENCES "coach_types"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


COMMIT;
