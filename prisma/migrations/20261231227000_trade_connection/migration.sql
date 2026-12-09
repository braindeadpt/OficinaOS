-- Ligação device-code ao OficinaOS Trade: token mc_* cifrado e apenas
-- metadados não secretos da conta ligada. Tudo aditivo e nulo por defeito.
ALTER TABLE "shop_settings"
  ADD COLUMN IF NOT EXISTS "tradeTokenEncrypted" TEXT,
  ADD COLUMN IF NOT EXISTS "tradeClientId" TEXT,
  ADD COLUMN IF NOT EXISTS "tradeInstanceId" TEXT,
  ADD COLUMN IF NOT EXISTS "tradeSellerName" TEXT,
  ADD COLUMN IF NOT EXISTS "tradeNifLast4" TEXT,
  ADD COLUMN IF NOT EXISTS "tradeScopes" JSONB,
  ADD COLUMN IF NOT EXISTS "tradeConnectedAt" TIMESTAMPTZ;
