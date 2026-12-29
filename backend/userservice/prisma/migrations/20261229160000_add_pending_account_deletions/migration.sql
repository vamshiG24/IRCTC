-- No foreign key: the row must outlive the deleted user until bookings are cancelled.
CREATE TABLE "pending_account_deletions" (
    "userId" UUID NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "pending_account_deletions_pkey" PRIMARY KEY ("userId")
);
CREATE INDEX "pending_account_deletions_nextAttemptAt_idx" ON "pending_account_deletions"("nextAttemptAt");
