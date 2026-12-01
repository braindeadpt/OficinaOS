-- Preço de revenda opcional da retoma: referência para o POS e base da
-- autorização de override de preço, sem alterar retomas existentes.

ALTER TABLE "trade_ins"
ADD COLUMN IF NOT EXISTS "resalePrice" DECIMAL(10,2);
