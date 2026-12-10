-- Persiste a identidade da pairing Cloud que classificou cada sequência e
-- limita recuperações locais de handoff independentemente do orçamento de
-- resposta ao cliente. Ambas as colunas são aditivas.
ALTER TABLE "bot_ai_reply_sequences" ADD COLUMN "aiCloudAccount" TEXT;
ALTER TABLE "bot_inbound_receipts" ADD COLUMN "handoffRetryCount" INTEGER NOT NULL DEFAULT 0;
