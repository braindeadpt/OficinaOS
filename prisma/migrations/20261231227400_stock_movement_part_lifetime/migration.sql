-- Identidade imutável da vida da ficha de catálogo no ledger. O FK partId
-- passa a NULL quando um undo apaga o artigo; esta cópia nunca muda e evita
-- misturar movimentos se um código/nome for reutilizado por outra ficha.

ALTER TABLE "stock_movements"
  ADD COLUMN IF NOT EXISTS "partLifetimeId" VARCHAR(80);
