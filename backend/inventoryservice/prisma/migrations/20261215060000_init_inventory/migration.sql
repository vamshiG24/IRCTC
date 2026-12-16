-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "RunStatus" AS ENUM ('OPEN', 'SUSPENDED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "AllocationStatus" AS ENUM ('HELD', 'BOOKED', 'RELEASED', 'EXPIRED');

-- CreateTable
CREATE TABLE "catalog_entities" (
    "entity_type" VARCHAR(30) NOT NULL,
    "entity_id" UUID NOT NULL,
    "source_revision" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "catalog_entities_pkey" PRIMARY KEY ("entity_type","entity_id")
);

-- CreateTable
CREATE TABLE "schedule_dependencies" (
    "schedule_id" UUID NOT NULL,
    "dependency_type" VARCHAR(30) NOT NULL,
    "dependency_id" UUID NOT NULL,

    CONSTRAINT "schedule_dependencies_pkey" PRIMARY KEY ("schedule_id","dependency_type","dependency_id")
);

-- CreateTable
CREATE TABLE "processed_events" (
    "event_id" UUID NOT NULL,
    "entity_type" VARCHAR(30) NOT NULL,
    "entity_id" UUID NOT NULL,
    "entity_revision" INTEGER NOT NULL,
    "status" VARCHAR(12) NOT NULL,
    "processed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
);

-- CreateTable
CREATE TABLE "inventory_jobs" (
    "schedule_id" UUID NOT NULL,
    "origin_date" DATE NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_jobs_pkey" PRIMARY KEY ("schedule_id","origin_date")
);

-- CreateTable
CREATE TABLE "train_runs" (
    "id" UUID NOT NULL,
    "schedule_id" UUID NOT NULL,
    "schedule_version" INTEGER NOT NULL,
    "origin_date" DATE NOT NULL,
    "train_id" UUID NOT NULL,
    "train_number" VARCHAR(10) NOT NULL,
    "train_name" VARCHAR(150) NOT NULL,
    "origin_timezone" VARCHAR(64) NOT NULL,
    "departure_at" TIMESTAMPTZ(3) NOT NULL,
    "arrival_at" TIMESTAMPTZ(3) NOT NULL,
    "status" "RunStatus" NOT NULL DEFAULT 'OPEN',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "train_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "run_stops" (
    "run_id" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "station_id" UUID NOT NULL,
    "code" VARCHAR(10) NOT NULL,
    "name" VARCHAR(150) NOT NULL,
    "timezone" VARCHAR(64) NOT NULL,
    "arrival_at" TIMESTAMPTZ(3),
    "departure_at" TIMESTAMPTZ(3),
    "distance_meters" INTEGER NOT NULL,

    CONSTRAINT "run_stops_pkey" PRIMARY KEY ("run_id","sequence")
);

-- CreateTable
CREATE TABLE "run_coaches" (
    "run_id" UUID NOT NULL,
    "coach_code" VARCHAR(10) NOT NULL,
    "position" INTEGER NOT NULL,
    "coach_type_id" UUID NOT NULL,
    "class_code" VARCHAR(4) NOT NULL,

    CONSTRAINT "run_coaches_pkey" PRIMARY KEY ("run_id","coach_code")
);

-- CreateTable
CREATE TABLE "seat_inventory" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "coach_code" VARCHAR(10) NOT NULL,
    "seat_number" VARCHAR(10) NOT NULL,
    "seat_type" VARCHAR(20) NOT NULL,
    "is_bookable" BOOLEAN NOT NULL,

    CONSTRAINT "seat_inventory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "seat_allocations" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "seat_id" UUID NOT NULL,
    "from_sequence" INTEGER NOT NULL,
    "to_sequence" INTEGER NOT NULL,
    "status" "AllocationStatus" NOT NULL,
    "expires_at" TIMESTAMPTZ(3),
    "user_id" UUID NOT NULL,
    "booking_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "seat_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_outbox_events" (
    "event_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_outbox_events_pkey" PRIMARY KEY ("event_id")
);

-- CreateTable
CREATE TABLE "inventory_checkpoints" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "inventory_checkpoints_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "inventory_audit_logs" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "request_id" UUID,
    "reason" VARCHAR(300) NOT NULL,
    "revision" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "schedule_dependencies_dependency_type_dependency_id_idx" ON "schedule_dependencies"("dependency_type", "dependency_id");

-- CreateIndex
CREATE INDEX "inventory_jobs_next_attempt_at_created_at_idx" ON "inventory_jobs"("next_attempt_at", "created_at");

-- CreateIndex
CREATE INDEX "train_runs_origin_date_status_idx" ON "train_runs"("origin_date", "status");

-- CreateIndex
CREATE UNIQUE INDEX "train_runs_schedule_id_origin_date_key" ON "train_runs"("schedule_id", "origin_date");

-- CreateIndex
CREATE UNIQUE INDEX "run_coaches_run_id_position_key" ON "run_coaches"("run_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "seat_inventory_run_id_coach_code_seat_number_key" ON "seat_inventory"("run_id", "coach_code", "seat_number");

-- CreateIndex
CREATE UNIQUE INDEX "seat_inventory_run_id_id_key" ON "seat_inventory"("run_id", "id");

-- CreateIndex
CREATE INDEX "seat_allocations_run_id_status_expires_at_idx" ON "seat_allocations"("run_id", "status", "expires_at");

-- CreateIndex
CREATE INDEX "inventory_outbox_events_published_at_next_attempt_at_idx" ON "inventory_outbox_events"("published_at", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_outbox_events_run_id_revision_key" ON "inventory_outbox_events"("run_id", "revision");

-- AddForeignKey
ALTER TABLE "run_stops" ADD CONSTRAINT "run_stops_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "train_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_coaches" ADD CONSTRAINT "run_coaches_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "train_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "seat_inventory" ADD CONSTRAINT "seat_inventory_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "train_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "seat_inventory" ADD CONSTRAINT "seat_inventory_run_id_coach_code_fkey" FOREIGN KEY ("run_id", "coach_code") REFERENCES "run_coaches"("run_id", "coach_code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "seat_allocations" ADD CONSTRAINT "seat_allocations_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "train_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "seat_allocations" ADD CONSTRAINT "seat_allocations_run_id_seat_id_fkey" FOREIGN KEY ("run_id", "seat_id") REFERENCES "seat_inventory"("run_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_outbox_events" ADD CONSTRAINT "inventory_outbox_events_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "train_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_audit_logs" ADD CONSTRAINT "inventory_audit_logs_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "train_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

