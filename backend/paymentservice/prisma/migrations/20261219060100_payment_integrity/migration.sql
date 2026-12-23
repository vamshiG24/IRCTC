ALTER TABLE payments ADD CONSTRAINT payment_amount CHECK(amount_paise BETWEEN 100 AND 2147483647 AND currency='INR');
ALTER TABLE payments ADD CONSTRAINT payment_mode CHECK(mode IN ('MOCK','RAZORPAY_TEST'));
ALTER TABLE payments ADD CONSTRAINT payment_status CHECK(status IN ('NEW','CREATING','READY','FAILED','PAID','REFUND_PENDING','REFUNDED','RECONCILIATION_REQUIRED'));
ALTER TABLE payments ADD CONSTRAINT payment_capture_reference CHECK(status NOT IN ('PAID','REFUND_PENDING','REFUNDED') OR payment_reference IS NOT NULL);
ALTER TABLE payments ADD CONSTRAINT payment_refund_command CHECK(status NOT IN ('REFUND_PENDING','REFUNDED') OR refund_command_id IS NOT NULL);
CREATE INDEX payment_worker_due_idx ON payments(status,next_attempt_at);
CREATE INDEX payment_outbox_pending_idx ON payment_outbox(next_attempt_at) WHERE published_at IS NULL;
