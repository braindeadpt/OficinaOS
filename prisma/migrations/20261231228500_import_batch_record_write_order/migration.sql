-- Ordem global de escrita da lineage. A sequência é atribuída quando as linhas
-- são persistidas na finalização do lote; como as escritas de catálogo da mesma
-- linha são serializadas por locks, esta ordem nunca aponta nos dois sentidos.

ALTER TABLE "import_batch_records"
  ADD COLUMN IF NOT EXISTS "writeOrder" BIGSERIAL;

CREATE UNIQUE INDEX IF NOT EXISTS "import_batch_records_writeOrder_key"
  ON "import_batch_records"("writeOrder");
