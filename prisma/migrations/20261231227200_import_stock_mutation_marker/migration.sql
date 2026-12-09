-- Marcador não sensível de ownership de stock, mantido depois da limpeza RGPD
-- dos payloads reversíveis.

ALTER TABLE "import_batch_records"
  ADD COLUMN IF NOT EXISTS "stockMutation" BOOLEAN NOT NULL DEFAULT false;
