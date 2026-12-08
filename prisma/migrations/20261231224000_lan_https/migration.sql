-- HTTPS na rede local. Só aditivo: estado público/certificado; a chave
-- privada nunca entra na base de dados nem nas exportações.
ALTER TABLE "shop_settings"
  ADD COLUMN IF NOT EXISTS "lanHttpsMode" TEXT NOT NULL DEFAULT 'off',
  ADD COLUMN IF NOT EXISTS "lanHttpsHostname" TEXT,
  ADD COLUMN IF NOT EXISTS "lanHttpsCertificatePem" TEXT,
  ADD COLUMN IF NOT EXISTS "lanHttpsIssuedAt" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "lanHttpsExpiresAt" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "lanHttpsRenewAfter" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "lanHttpsLastIp" TEXT,
  ADD COLUMN IF NOT EXISTS "lanHttpsDnsStatus" TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS "lanHttpsDnsCheckedAt" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "lanHttpsDnsDetail" TEXT,
  ADD COLUMN IF NOT EXISTS "lanHttpsLastError" TEXT,
  ADD COLUMN IF NOT EXISTS "lanHttpsLastAttemptAt" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "lanHttpsManualUpdatedAt" TIMESTAMPTZ(6);
