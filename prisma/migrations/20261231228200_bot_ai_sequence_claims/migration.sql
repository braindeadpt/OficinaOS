ALTER TABLE "bot_ai_reply_sequences"
  ADD COLUMN "claimToken" TEXT,
  ADD COLUMN "cancelVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "aiReplySlotClaimedAt" TIMESTAMPTZ,
  ADD COLUMN "reservedGeneration" INTEGER,
  ADD COLUMN "reservedReply" TEXT;

ALTER TABLE "bot_inbound_receipts"
  ADD COLUMN "replySubmittedAt" TIMESTAMPTZ,
  ADD COLUMN "sequenceCancelledAt" TIMESTAMPTZ;
