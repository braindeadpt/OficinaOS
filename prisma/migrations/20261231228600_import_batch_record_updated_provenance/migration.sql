-- Proveniência temporal não pessoal da escrita importada. Estes carimbos ficam
-- disponíveis depois da limpeza dos payloads para o undo distinguir reversões
-- de importações de edições externas, sem copiar valores de catálogo/clientes.

ALTER TABLE "import_batch_records"
  ADD COLUMN IF NOT EXISTS "previousUpdatedAt" TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS "mutationUpdatedAt" TIMESTAMPTZ;


UPDATE "import_batch_records"
SET
  "previousUpdatedAt" = COALESCE(
    "previousUpdatedAt",
    ("previousValues" -> '__undoProvenance' ->> 'previousUpdatedAt')::timestamptz
  ),
  "mutationUpdatedAt" = COALESCE(
    "mutationUpdatedAt",
    ("previousValues" -> '__undoProvenance' ->> 'mutationUpdatedAt')::timestamptz
  )
WHERE "previousValues" ? '__undoProvenance';

CREATE INDEX IF NOT EXISTS "import_batch_records_entity_recordId_mutationUpdatedAt_idx"
  ON "import_batch_records"("entity", "recordId", "mutationUpdatedAt");
