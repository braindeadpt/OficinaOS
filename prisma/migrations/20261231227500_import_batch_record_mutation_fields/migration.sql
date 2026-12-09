-- Guarda apenas os nomes dos campos de catálogo ainda pertencentes a cada
-- linha importada. Os valores continuam a ser limpos no fim do prazo/undo;
-- estes nomes são metadados não pessoais para ordenar reversões de catálogo.

ALTER TABLE "import_batch_records"
  ADD COLUMN IF NOT EXISTS "mutationFields" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE "import_batch_records"
SET "mutationFields" = ARRAY(SELECT jsonb_object_keys("mutationValues"))
WHERE "mutationValues" IS NOT NULL
  AND jsonb_typeof("mutationValues") = 'object';
