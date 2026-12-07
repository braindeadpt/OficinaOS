CREATE TABLE IF NOT EXISTS "bot_inbound_receipts" (
  "id" TEXT NOT NULL,
  "channel" TEXT NOT NULL,
  "externalId" TEXT NOT NULL,
  "replyDoneAt" TIMESTAMPTZ,
  "replyStartedAt" TIMESTAMPTZ,
  "replyFailedAt" TIMESTAMPTZ,
  "handoffPendingAt" TIMESTAMPTZ,
  "handoffCompletedAt" TIMESTAMPTZ,
  "silentReply" BOOLEAN NOT NULL DEFAULT false,
  "jobId" TEXT,
  "jobCode" TEXT,
  "customerName" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ NOT NULL,

  CONSTRAINT "bot_inbound_receipts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "bot_inbound_receipts_channel_externalId_key"
  ON "bot_inbound_receipts"("channel", "externalId");

