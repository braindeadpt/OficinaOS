-- Migração aditiva para reconciliar falhas terminais do outbox na caixa de entrada.
ALTER TABLE "notification_outbox"
  ADD COLUMN IF NOT EXISTS "failureCategory" TEXT,
  ADD COLUMN IF NOT EXISTS "failureCode" INTEGER,
  ADD COLUMN IF NOT EXISTS "failureSubcode" INTEGER,
  ADD COLUMN IF NOT EXISTS "failureRetryable" BOOLEAN,
  ADD COLUMN IF NOT EXISTS "failureFbtraceId" TEXT,
  ADD COLUMN IF NOT EXISTS "failureInboxChannel" TEXT,
  ADD COLUMN IF NOT EXISTS "inboxMessageId" TEXT,
  ADD COLUMN IF NOT EXISTS "inboxFailureRecordedAt" TIMESTAMPTZ;
