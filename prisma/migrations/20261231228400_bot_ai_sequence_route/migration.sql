-- Rota da resposta diferida: canal transporte/conta capturados no inbound.
ALTER TABLE "bot_ai_reply_sequences"
  ADD COLUMN "replyTransport" TEXT,
  ADD COLUMN "replyAccount" TEXT;
