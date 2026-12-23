-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "bookings" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "request_hash" VARCHAR(64) NOT NULL,
    "run_id" UUID NOT NULL,
    "from_sequence" INTEGER NOT NULL,
    "to_sequence" INTEGER NOT NULL,
    "class_code" VARCHAR(4) NOT NULL,
    "passengers" JSONB NOT NULL,
    "state" VARCHAR(30) NOT NULL DEFAULT 'RESERVING',
    "payment_state" VARCHAR(30) NOT NULL DEFAULT 'NOT_REQUESTED',
    "attempt_id" UUID NOT NULL,
    "payment_command_id" UUID NOT NULL,
    "refund_command_id" UUID NOT NULL,
    "payment_reference" VARCHAR(150),
    "amount_paise" INTEGER,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',
    "journey" JSONB,
    "seats" JSONB,
    "deadline_at" TIMESTAMPTZ(3) NOT NULL,
    "hold_expires_at" TIMESTAMPTZ(3),
    "cancel_requested" BOOLEAN NOT NULL DEFAULT false,
    "failure_code" VARCHAR(80),
    "revision" INTEGER NOT NULL DEFAULT 1,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" VARCHAR(80),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "bookings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_outbox_events" (
    "id" UUID NOT NULL,
    "sequence" BIGSERIAL NOT NULL,
    "booking_id" UUID NOT NULL,
    "dedupe_key" VARCHAR(100) NOT NULL,
    "payload" JSONB NOT NULL,
    "published_at" TIMESTAMPTZ(3),
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "booking_outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processed_events" (
    "event_id" UUID NOT NULL,
    "source" VARCHAR(20) NOT NULL,
    "processed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
);

-- CreateTable
CREATE TABLE "booking_transitions" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "from_state" VARCHAR(30) NOT NULL,
    "to_state" VARCHAR(30) NOT NULL,
    "reason" VARCHAR(80) NOT NULL,
    "revision" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "booking_transitions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bookings_state_next_attempt_at_idx" ON "bookings"("state", "next_attempt_at");

-- CreateIndex
CREATE INDEX "bookings_run_id_state_idx" ON "bookings"("run_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "bookings_user_id_idempotency_key_key" ON "bookings"("user_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "booking_outbox_events_sequence_key" ON "booking_outbox_events"("sequence");

-- CreateIndex
CREATE UNIQUE INDEX "booking_outbox_events_dedupe_key_key" ON "booking_outbox_events"("dedupe_key");

-- CreateIndex
CREATE INDEX "booking_outbox_events_published_at_next_attempt_at_idx" ON "booking_outbox_events"("published_at", "next_attempt_at");

-- AddForeignKey
ALTER TABLE "booking_outbox_events" ADD CONSTRAINT "booking_outbox_events_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_transitions" ADD CONSTRAINT "booking_transitions_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

