ALTER TABLE "business_messages"
  ADD COLUMN IF NOT EXISTS "waMessageId" TEXT,
  ADD COLUMN IF NOT EXISTS "waDeliveryStatus" TEXT,
  ADD COLUMN IF NOT EXISTS "waDeliveryAt" TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS "waErrorCategory" TEXT,
  ADD COLUMN IF NOT EXISTS "waErrorCode" INTEGER,
  ADD COLUMN IF NOT EXISTS "waErrorSubcode" INTEGER,
  ADD COLUMN IF NOT EXISTS "waErrorRetryable" BOOLEAN,
  ADD COLUMN IF NOT EXISTS "waErrorFbtraceId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "business_messages_waMessageId_key"
  ON "business_messages"("waMessageId");

ALTER TABLE "shop_settings"
  ADD COLUMN IF NOT EXISTS "botWhatsAppTypingEnabled" BOOLEAN NOT NULL DEFAULT false;
