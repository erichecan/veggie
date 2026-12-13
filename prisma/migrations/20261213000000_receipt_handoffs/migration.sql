CREATE TABLE "ReceiptHandoff" (
    "id" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "customerId" TEXT NOT NULL,
    "paymentJournalId" TEXT NOT NULL,
    "invoiceIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "amount" DECIMAL(12,2) NOT NULL,
    "method" TEXT NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "note" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "createdById" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedAt" TIMESTAMP(3),
    "confirmedById" TEXT,
    "confirmedByName" TEXT,
    "paymentIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],

    CONSTRAINT "ReceiptHandoff_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ReceiptHandoff_idempotencyKey_key" ON "ReceiptHandoff"("idempotencyKey");
CREATE INDEX "ReceiptHandoff_status_paidAt_idx" ON "ReceiptHandoff"("status", "paidAt");
CREATE INDEX "ReceiptHandoff_customerId_paidAt_idx" ON "ReceiptHandoff"("customerId", "paidAt");

ALTER TABLE "ReceiptHandoff" ADD CONSTRAINT "ReceiptHandoff_customerId_fkey"
  FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReceiptHandoff" ADD CONSTRAINT "ReceiptHandoff_paymentJournalId_fkey"
  FOREIGN KEY ("paymentJournalId") REFERENCES "PaymentJournal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
