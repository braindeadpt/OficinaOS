-- FX2 follow-up — a taxa usada no IVA da margem é a taxa normal da loja no
-- momento da revenda, não a taxa da região atual ao ler o relatório. As
-- linhas M13 históricas recebem a taxa da região atual como melhor
-- aproximação possível; daqui em diante o valor é escrito na própria linha.

UPDATE "sale_items"
SET "taxRatePercent" = CASE COALESCE((
  SELECT "fiscalRegion"::text FROM "shop_settings" WHERE "id" = 'default'
), 'CONTINENTE')
  WHEN 'MADEIRA' THEN 22
  WHEN 'ACORES' THEN 16
  ELSE 23
END
WHERE "taxExemptionReason" = 'M13';

UPDATE "job_parts"
SET "taxRatePercent" = CASE COALESCE((
  SELECT "fiscalRegion"::text FROM "shop_settings" WHERE "id" = 'default'
), 'CONTINENTE')
  WHEN 'MADEIRA' THEN 22
  WHEN 'ACORES' THEN 16
  ELSE 23
END
WHERE "taxExemptionReason" = 'M13';
