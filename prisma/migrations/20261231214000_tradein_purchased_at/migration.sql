-- Data em que a retoma passou a PURCHASED, necessária para reconstruir o
-- inventário anual numa data sem depender de updatedAt (que a edição do
-- preço de revenda pode alterar). O backfill é a melhor aproximação para
-- dados existentes: updatedAt nas retomas ainda por vender; createdAt nas
-- já vendidas, porque o histórico anterior não existe.

ALTER TABLE "trade_ins"
ADD COLUMN IF NOT EXISTS "purchasedAt" TIMESTAMPTZ;

UPDATE "trade_ins"
SET "purchasedAt" = CASE
  WHEN status = 'PURCHASED' THEN "updatedAt"
  ELSE "createdAt"
END
WHERE status IN ('PURCHASED', 'SOLD')
  AND "purchasedAt" IS NULL;
