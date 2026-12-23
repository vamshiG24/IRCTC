-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "payments" (
    "attempt_id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "command_id" UUID NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "deadline_at" TIMESTAMPTZ(3) NOT NULL,
    "mode" VARCHAR(20) NOT NULL,
    "status" VARCHAR(30) NOT NULL DEFAULT 'NEW',
    "cancelled" BOOLEAN NOT NULL DEFAULT false,
    "order_id" VARCHAR(100),
    "payment_reference" VARCHAR(150),
    "refund_command_id" UUID,
    "refund_id" VARCHAR(100),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" VARCHAR(80),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("attempt_id")
);

-- CreateTable
CREATE TABLE "payment_inbox" (
    "id" VARCHAR(150) NOT NULL,
    "booking_id" UUID,
    "type" VARCHAR(60) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_inbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_outbox" (
    "id" UUID NOT NULL,
    "dedupe_key" VARCHAR(150) NOT NULL,
    "booking_id" UUID NOT NULL,
    "payload" JSONB NOT NULL,
    "published_at" TIMESTAMPTZ(3),
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "payment_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payments_booking_id_key" ON "payments"("booking_id");

-- CreateIndex
CREATE UNIQUE INDEX "payments_command_id_key" ON "payments"("command_id");

-- CreateIndex
CREATE UNIQUE INDEX "payments_order_id_key" ON "payments"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "payments_payment_reference_key" ON "payments"("payment_reference");

-- CreateIndex
CREATE UNIQUE INDEX "payments_refund_command_id_key" ON "payments"("refund_command_id");

-- CreateIndex
CREATE UNIQUE INDEX "payments_refund_id_key" ON "payments"("refund_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_outbox_dedupe_key_key" ON "payment_outbox"("dedupe_key");
