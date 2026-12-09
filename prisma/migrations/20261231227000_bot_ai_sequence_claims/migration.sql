ALTER TABLE "bot_ai_reply_sequences"
  ADD COLUMN "claimToken" TEXT,
  ADD COLUMN "cancelVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "reservedGeneration" INTEGER,
  ADD COLUMN "reservedReply" TEXT;
