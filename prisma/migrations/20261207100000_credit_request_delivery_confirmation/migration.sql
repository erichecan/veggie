ALTER TABLE "CreditNoteRequest"
  ADD COLUMN "deliveryConfirmationRequired" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "deliveryConfirmedAt" TIMESTAMP(3),
  ADD COLUMN "deliveryConfirmedById" TEXT,
  ADD COLUMN "deliveryConfirmedByName" TEXT,
  ADD COLUMN "deliveryConfirmationNote" TEXT;

-- Requests created from a delivery return need an operational confirmation before Finance review.
UPDATE "CreditNoteRequest"
SET "deliveryConfirmationRequired" = true
WHERE "sourceReturnId" IS NOT NULL;
