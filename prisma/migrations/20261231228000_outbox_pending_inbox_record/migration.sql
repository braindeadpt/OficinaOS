-- Migração aditiva: liquidação adiada do registo na inbox após recusa
-- terminal do provider (#335). A entrada passa logo a FAILED (nunca
-- reenviada); estes campos guiam a via de liquidação com backoff de 24h.
ALTER TABLE "notification_outbox"
  ADD COLUMN IF NOT EXISTS "failureConversationId" TEXT,
  ADD COLUMN IF NOT EXISTS "inboxRecordPendingAt" TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS "inboxRecordNextAttemptAt" TIMESTAMPTZ;
