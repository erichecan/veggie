CREATE TABLE "SageExportBatch" (
  "id" TEXT NOT NULL,
  "batchNumber" TEXT NOT NULL,
  "entityType" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'EXPORTED',
  "fileName" TEXT NOT NULL,
  "rowCount" INTEGER NOT NULL,
  "netAmount" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "taxAmount" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "grossAmount" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "recordIds" TEXT[] NOT NULL,
  "snapshot" JSONB NOT NULL,
  "createdById" TEXT NOT NULL,
  "createdByName" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "importedAt" TIMESTAMP(3),
  "reconciledAt" TIMESTAMP(3),
  "notes" TEXT,
  CONSTRAINT "SageExportBatch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SageExportBatch_batchNumber_key" ON "SageExportBatch"("batchNumber");
CREATE INDEX "SageExportBatch_entityType_createdAt_idx" ON "SageExportBatch"("entityType", "createdAt");
CREATE INDEX "SageExportBatch_status_createdAt_idx" ON "SageExportBatch"("status", "createdAt");
