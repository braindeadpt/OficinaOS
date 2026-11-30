-- FX2 — região fiscal, códigos estáveis de artigos/serviços e regime da margem.

CREATE TYPE "FiscalRegion" AS ENUM ('CONTINENTE', 'MADEIRA', 'ACORES');
ALTER TABLE "shop_settings"
  ADD COLUMN "fiscalRegion" "FiscalRegion" NOT NULL DEFAULT 'CONTINENTE',
  ADD COLUMN "tradeInAutoPurgeYears" INTEGER;

ALTER TABLE "parts_catalog" ADD COLUMN "code" TEXT;
WITH numbered AS (
  SELECT "id", ROW_NUMBER() OVER (ORDER BY "createdAt", "id") AS rn
  FROM "parts_catalog"
)
UPDATE "parts_catalog" p
SET "code" = 'P-' || LPAD(numbered.rn::text, 6, '0')
FROM numbered
WHERE numbered."id" = p."id";
ALTER TABLE "parts_catalog" ALTER COLUMN "code" SET NOT NULL;
CREATE UNIQUE INDEX "parts_catalog_code_key" ON "parts_catalog"("code");

ALTER TABLE "repair_catalog" ADD COLUMN "code" TEXT;
WITH numbered AS (
  SELECT "id", ROW_NUMBER() OVER (ORDER BY "createdAt", "id") AS rn
  FROM "repair_catalog"
)
UPDATE "repair_catalog" r
SET "code" = 'SRV-' || LPAD(numbered.rn::text, 6, '0')
FROM numbered
WHERE numbered."id" = r."id";
ALTER TABLE "repair_catalog" ALTER COLUMN "code" SET NOT NULL;
CREATE UNIQUE INDEX "repair_catalog_code_key" ON "repair_catalog"("code");

ALTER TABLE "sale_items"
  ADD COLUMN "tradeInId" TEXT,
  ADD COLUMN "itemCode" TEXT,
  ADD COLUMN "taxRatePercent" INTEGER,
  ADD COLUMN "taxExemptionReason" TEXT;
CREATE INDEX "sale_items_tradeInId_idx" ON "sale_items"("tradeInId");
ALTER TABLE "sale_items"
  ADD CONSTRAINT "sale_items_tradeInId_fkey"
  FOREIGN KEY ("tradeInId") REFERENCES "trade_ins"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "job_parts"
  ADD COLUMN "tradeInId" TEXT,
  ADD COLUMN "itemCode" TEXT,
  ADD COLUMN "taxRatePercent" INTEGER,
  ADD COLUMN "taxExemptionReason" TEXT;
CREATE INDEX "job_parts_tradeInId_idx" ON "job_parts"("tradeInId");
ALTER TABLE "job_parts"
  ADD CONSTRAINT "job_parts_tradeInId_fkey"
  FOREIGN KEY ("tradeInId") REFERENCES "trade_ins"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "job_repairs" ADD COLUMN "itemCode" TEXT;

-- Linhas ainda não faturadas herdam o código estável do catálogo; linhas
-- ad hoc sem catálogo ficam com o código genérico usado na emissão.
UPDATE "sale_items" si
SET "itemCode" = pc."code"
FROM "parts_catalog" pc
WHERE si."partId" = pc."id" AND si."itemCode" IS NULL;
UPDATE "sale_items" SET "itemCode" = 'ACC-GENERICO' WHERE "itemCode" IS NULL;
UPDATE "job_parts" jp
SET "itemCode" = pc."code"
FROM "parts_catalog" pc
WHERE jp."partId" = pc."id" AND jp."itemCode" IS NULL;
UPDATE "job_parts" SET "itemCode" = 'PRT-GENERICO' WHERE "itemCode" IS NULL;
UPDATE "job_repairs" jr
SET "itemCode" = rc."code"
FROM "repair_catalog" rc
WHERE jr."repairId" = rc."id" AND jr."itemCode" IS NULL;
UPDATE "job_repairs" SET "itemCode" = 'SRV-REPARACAO' WHERE "itemCode" IS NULL;

ALTER TABLE "trade_ins"
  ADD COLUMN "sellerAddress" TEXT,
  ADD COLUMN "color" TEXT,
  ADD COLUMN "idDocumentVerified" BOOLEAN NOT NULL DEFAULT false;

CREATE TYPE "TradeInDocumentKind" AS ENUM ('ID_DOCUMENT', 'ORIGINAL_INVOICE');
CREATE TYPE "TradeInDocumentAccessAction" AS ENUM ('VIEW', 'VIEW_FAILED', 'DELETE');

CREATE TABLE "trade_in_document_attachments" (
  "id" TEXT NOT NULL,
  "tradeInId" TEXT NOT NULL,
  "kind" "TradeInDocumentKind" NOT NULL,
  "fileName" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "sizeBytes" INTEGER NOT NULL,
  "encryptedPath" TEXT NOT NULL,
  "createdById" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deletedAt" TIMESTAMPTZ,
  "deletedById" TEXT,
  CONSTRAINT "trade_in_document_attachments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "trade_in_document_attachments_tradeInId_createdAt_idx"
  ON "trade_in_document_attachments"("tradeInId", "createdAt");
ALTER TABLE "trade_in_document_attachments"
  ADD CONSTRAINT "trade_in_document_attachments_tradeInId_fkey"
  FOREIGN KEY ("tradeInId") REFERENCES "trade_ins"("id")
  ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "trade_in_document_attachments_createdById_fkey"
  FOREIGN KEY ("createdById") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "trade_in_document_attachments_deletedById_fkey"
  FOREIGN KEY ("deletedById") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "trade_in_document_access_logs" (
  "id" TEXT NOT NULL,
  "attachmentId" TEXT NOT NULL,
  "action" "TradeInDocumentAccessAction" NOT NULL,
  "userId" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "trade_in_document_access_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "trade_in_document_access_logs_attachmentId_createdAt_idx"
  ON "trade_in_document_access_logs"("attachmentId", "createdAt");
CREATE INDEX "trade_in_document_access_logs_userId_createdAt_idx"
  ON "trade_in_document_access_logs"("userId", "createdAt");
ALTER TABLE "trade_in_document_access_logs"
  ADD CONSTRAINT "trade_in_document_access_logs_attachmentId_fkey"
  FOREIGN KEY ("attachmentId") REFERENCES "trade_in_document_attachments"("id")
  ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "trade_in_document_access_logs_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
