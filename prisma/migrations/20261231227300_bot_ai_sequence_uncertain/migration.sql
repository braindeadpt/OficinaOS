ALTER TABLE "bot_ai_reply_sequences"
  ADD COLUMN "uncertainReply" TEXT,
  ADD COLUMN "uncertainReplyAt" TIMESTAMPTZ;
