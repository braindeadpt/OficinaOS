-- Recuperação de sequências diferidas: separação lógica por conversa/rota,
-- preservação do remetente original e fronteira de submissão por geração. Aditivo.
ALTER TABLE "bot_ai_reply_sequences"
  ADD COLUMN "inboxConversationKey" TEXT,
  ADD COLUMN "pendingAiReplySlotClaimedAt" TIMESTAMPTZ;

CREATE INDEX "bot_ai_reply_sequences_inboxConversationKey_idx"
  ON "bot_ai_reply_sequences" ("inboxConversationKey");

ALTER TABLE "bot_ai_reply_sequence_messages"
  ADD COLUMN "senderPhone" TEXT,
  ADD COLUMN "sequenceGeneration" INTEGER,
  ADD COLUMN "submittedGeneration" INTEGER;

UPDATE "bot_ai_reply_sequences"
SET "inboxConversationKey" = "conversationKey"
WHERE "inboxConversationKey" IS NULL;
