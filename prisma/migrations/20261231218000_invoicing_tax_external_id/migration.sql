-- Escolha do imposto real da conta de faturação. Aditivo: configurações
-- antigas continuam a usar invoicingTaxName até a loja escolher de novo.

ALTER TABLE "shop_settings"
ADD COLUMN IF NOT EXISTS "invoicingTaxExternalId" TEXT;
