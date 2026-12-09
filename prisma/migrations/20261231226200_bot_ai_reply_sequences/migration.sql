-- Espera da IA por sequências de mensagens: estado persistente para sobreviver
-- a reinícios e garantir processamento único. Aditivo.
ALTER TABLE "shop_settings"
  ADD COLUMN IF NOT EXISTS "botAiReplyDebounceSeconds" INTEGER NOT NULL DEFAULT 8;

CREATE TABLE IF NOT EXISTS "bot_ai_reply_sequences" (
  "id" TEXT NOT NULL,
  "channel" TEXT NOT NULL,
  "conversationKey" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "generation" INTEGER NOT NULL DEFAULT 1,
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "firstMessageAt" TIMESTAMPTZ NOT NULL,
  "lastMessageAt" TIMESTAMPTZ NOT NULL,
  "dueAt" TIMESTAMPTZ NOT NULL,
  "maxWaitUntil" TIMESTAMPTZ NOT NULL,
  "processingStartedAt" TIMESTAMPTZ,
  "processedAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "bot_ai_reply_sequences_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "bot_ai_reply_sequences_conversationKey_key"
  ON "bot_ai_reply_sequences"("conversationKey");
CREATE INDEX IF NOT EXISTS "bot_ai_reply_sequences_status_dueAt_idx"
  ON "bot_ai_reply_sequences"("status", "dueAt");

CREATE TABLE IF NOT EXISTS "bot_ai_reply_sequence_messages" (
  "id" TEXT NOT NULL,
  "sequenceId" TEXT NOT NULL,
  "channel" TEXT NOT NULL,
  "externalId" TEXT NOT NULL,
  "inboxMessageId" TEXT,
  "text" TEXT NOT NULL,
  "messageCreatedAt" TIMESTAMPTZ NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bot_ai_reply_sequence_messages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "bot_ai_reply_sequence_messages_channel_externalId_key"
  ON "bot_ai_reply_sequence_messages"("channel", "externalId");
CREATE INDEX IF NOT EXISTS "bot_ai_reply_sequence_messages_sequenceId_createdAt_idx"
  ON "bot_ai_reply_sequence_messages"("sequenceId", "createdAt");

ALTER TABLE "bot_ai_reply_sequence_messages"
  ADD CONSTRAINT "bot_ai_reply_sequence_messages_sequenceId_fkey"
  FOREIGN KEY ("sequenceId") REFERENCES "bot_ai_reply_sequences"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
