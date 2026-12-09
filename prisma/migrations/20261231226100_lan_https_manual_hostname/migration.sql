-- Hostname concreto do certificado manual, preservado quando as colunas
-- públicas passam temporariamente a descrever o certificado Cloud/Pro.
ALTER TABLE "shop_settings"
ADD COLUMN IF NOT EXISTS "lanHttpsManualHostname" TEXT;

UPDATE "shop_settings"
SET "lanHttpsManualHostname" = "lanHttpsHostname"
WHERE "lanHttpsMode" = 'manual'
  AND "lanHttpsManualHostname" IS NULL
  AND "lanHttpsHostname" IS NOT NULL;
