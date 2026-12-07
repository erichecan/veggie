ALTER TABLE "ReceiptManifestEntry"
  ADD COLUMN "accountingClass" TEXT,
  ADD COLUMN "collectedAmount" DECIMAL(14,2),
  ADD COLUMN "collectionMethod" TEXT,
  ADD COLUMN "classifiedAt" TIMESTAMP(3),
  ADD COLUMN "classifiedBy" TEXT;
