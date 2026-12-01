-- FX2 follow-up — a taxa usada no IVA da margem é a taxa normal da loja no
-- momento da revenda, não a taxa da região atual ao ler o relatório. Fica numa
-- coluna própria porque taxRatePercent representa a taxa da linha no documento
-- (0 % nas linhas M13). As linhas M13 históricas recebem a taxa da região
-- atual como melhor aproximação possível.

ALTER TABLE "sale_items" ADD COLUMN "marginVatRatePercent" INTEGER;
ALTER TABLE "job_parts" ADD COLUMN "marginVatRatePercent" INTEGER;

UPDATE "sale_items"
SET "marginVatRatePercent" = CASE COALESCE((
  SELECT "fiscalRegion"::text FROM "shop_settings" WHERE "id" = 'default'
), 'CONTINENTE')
  WHEN 'MADEIRA' THEN 22
  WHEN 'ACORES' THEN 16
  ELSE 23
END
WHERE "taxExemptionReason" = 'M13';

UPDATE "job_parts"
SET "marginVatRatePercent" = CASE COALESCE((
  SELECT "fiscalRegion"::text FROM "shop_settings" WHERE "id" = 'default'
), 'CONTINENTE')
  WHEN 'MADEIRA' THEN 22
  WHEN 'ACORES' THEN 16
  ELSE 23
END
WHERE "taxExemptionReason" = 'M13';
