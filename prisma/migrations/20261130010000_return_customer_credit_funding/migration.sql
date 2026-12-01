ALTER TABLE "Payment" ADD COLUMN "creditNoteId" TEXT;

CREATE INDEX "Payment_creditNoteId_idx" ON "Payment"("creditNoteId");

ALTER TABLE "Payment"
ADD CONSTRAINT "Payment_creditNoteId_fkey"
FOREIGN KEY ("creditNoteId") REFERENCES "CreditNote"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
