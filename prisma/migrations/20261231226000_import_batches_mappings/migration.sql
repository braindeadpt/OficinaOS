-- PR 2 do importador: lotes reversíveis, mapeamentos guardados e referência
-- externa de artigos. Idempotente e sem perda de dados; nunca copia conteúdo de ficheiros.

ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'DATA_IMPORT_UNDONE';

DO $$
BEGIN
  CREATE TYPE "ImportBatchStatus" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED', 'UNDONE', 'PARTIALLY_UNDONE');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "parts_catalog"
  ADD COLUMN IF NOT EXISTS "externalRef" VARCHAR(80);
CREATE UNIQUE INDEX IF NOT EXISTS "parts_catalog_externalRef_key"
  ON "parts_catalog" ("externalRef");

ALTER TABLE "stock_movements"
  ADD COLUMN IF NOT EXISTS "partName" VARCHAR(120);
ALTER TABLE "stock_movements"
  ADD COLUMN IF NOT EXISTS "source" VARCHAR(20);
ALTER TABLE "stock_movements"
  ALTER COLUMN "partId" DROP NOT NULL;
ALTER TABLE "stock_movements"
  DROP CONSTRAINT IF EXISTS "stock_movements_partId_fkey";
DO $$
BEGIN
  ALTER TABLE "stock_movements"
    ADD CONSTRAINT "stock_movements_partId_fkey"
    FOREIGN KEY ("partId") REFERENCES "parts_catalog" ("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "import_batches" (
  "id" TEXT NOT NULL,
  "entity" TEXT NOT NULL,
  "fileName" TEXT,
  "fileHash" TEXT,
  "status" "ImportBatchStatus" NOT NULL DEFAULT 'RUNNING',
  "totalRows" INTEGER NOT NULL DEFAULT 0,
  "createdCount" INTEGER NOT NULL DEFAULT 0,
  "updatedCount" INTEGER NOT NULL DEFAULT 0,
  "skippedCount" INTEGER NOT NULL DEFAULT 0,
  "reviewCount" INTEGER NOT NULL DEFAULT 0,
  "errorCount" INTEGER NOT NULL DEFAULT 0,
  "reconciliation" JSONB,
  "undoResult" JSONB,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "undoneAt" TIMESTAMPTZ,
  "undoneById" TEXT,
  CONSTRAINT "import_batches_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "import_batch_records" (
  "id" TEXT NOT NULL,
  "batchId" TEXT NOT NULL,
  "entity" TEXT NOT NULL,
  "recordId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "rowNo" INTEGER NOT NULL,
  "sequence" INTEGER NOT NULL DEFAULT 0,
  "snapshot" JSONB,
  "previousValues" JSONB,
  "mutationValues" JSONB,
  "undoState" TEXT,
  "writtenAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "import_batch_records_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "import_column_mappings" (
  "id" TEXT NOT NULL,
  "entity" TEXT NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "mapping" JSONB NOT NULL,
  "valueMapping" JSONB,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "import_column_mappings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "import_column_mappings_entity_name_key"
  ON "import_column_mappings" ("entity", "name");
CREATE INDEX IF NOT EXISTS "import_column_mappings_entity_idx"
  ON "import_column_mappings" ("entity");
CREATE INDEX IF NOT EXISTS "import_batches_entity_createdAt_idx"
  ON "import_batches" ("entity", "createdAt");
CREATE INDEX IF NOT EXISTS "import_batches_createdById_idx"
  ON "import_batches" ("createdById");
CREATE INDEX IF NOT EXISTS "import_batch_records_batchId_idx"
  ON "import_batch_records" ("batchId");
CREATE INDEX IF NOT EXISTS "import_batch_records_entity_recordId_idx"
  ON "import_batch_records" ("entity", "recordId");
CREATE INDEX IF NOT EXISTS "import_batch_records_batchId_sequence_idx"
  ON "import_batch_records" ("batchId", "sequence");

DO $$
BEGIN
  ALTER TABLE "import_batches"
    ADD CONSTRAINT "import_batches_createdById_fkey"
    FOREIGN KEY ("createdById") REFERENCES "users" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE "import_batches"
    ADD CONSTRAINT "import_batches_undoneById_fkey"
    FOREIGN KEY ("undoneById") REFERENCES "users" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE "import_batch_records"
    ADD CONSTRAINT "import_batch_records_batchId_fkey"
    FOREIGN KEY ("batchId") REFERENCES "import_batches" ("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE "import_column_mappings"
    ADD CONSTRAINT "import_column_mappings_createdById_fkey"
    FOREIGN KEY ("createdById") REFERENCES "users" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
