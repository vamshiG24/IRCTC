BEGIN;
ALTER TABLE payments DROP CONSTRAINT payment_status;
ALTER TABLE payments ADD CONSTRAINT payment_status CHECK(status IN ('NEW','CREATING','READY','FAILED','PAID','REFUND_PENDING','REFUND_PAUSED','REFUNDED','RECONCILIATION_REQUIRED'));
ALTER TABLE payments DROP CONSTRAINT payment_capture_reference;
ALTER TABLE payments ADD CONSTRAINT payment_capture_reference CHECK(status NOT IN ('PAID','REFUND_PENDING','REFUND_PAUSED','REFUNDED') OR payment_reference IS NOT NULL);
ALTER TABLE payments DROP CONSTRAINT payment_refund_command;
ALTER TABLE payments ADD CONSTRAINT payment_refund_command CHECK(status NOT IN ('REFUND_PENDING','REFUND_PAUSED','REFUNDED') OR refund_command_id IS NOT NULL);
COMMIT;
