-- Safe retries and one combined receipt transaction per customer per calendar month.
ALTER TABLE "PaymentBatch"
  ADD COLUMN "idempotencyKey" TEXT,
  ADD COLUMN "transactionMonth" TEXT;

-- Preserve historical data while reserving each existing customer/month.
WITH ranked AS (
  SELECT "id", "customerId", to_char("paidAt", 'YYYY-MM') AS month_key,
         row_number() OVER (PARTITION BY "customerId", date_trunc('month', "paidAt") ORDER BY "paidAt", "id") AS position
  FROM "PaymentBatch"
)
UPDATE "PaymentBatch" AS batch
SET "transactionMonth" = ranked.month_key
FROM ranked
WHERE batch."id" = ranked."id" AND ranked.position = 1;

CREATE UNIQUE INDEX "PaymentBatch_idempotencyKey_key" ON "PaymentBatch"("idempotencyKey");
CREATE UNIQUE INDEX "PaymentBatch_customerId_transactionMonth_key" ON "PaymentBatch"("customerId", "transactionMonth");
