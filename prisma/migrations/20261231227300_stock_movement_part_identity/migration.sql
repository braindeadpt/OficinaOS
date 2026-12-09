-- Identidade denormalizada do artigo para o inventário histórico depois de
-- um undo apagar a linha do catálogo sem apagar o ledger append-only.

ALTER TABLE "stock_movements"
  ADD COLUMN IF NOT EXISTS "partCode" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "partCategory" VARCHAR(40);
