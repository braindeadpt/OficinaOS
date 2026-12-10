-- Marca a única recuperação extra concedida depois de uma rejeição
-- definitiva do provider. Sem esta fronteira persistente, rejeições
-- repetidas podiam reciclar orçamentos de retry para o mesmo trabalho.
ALTER TABLE "bot_ai_reply_sequence_messages" ADD COLUMN "submissionRecoveryAt" TIMESTAMPTZ;
