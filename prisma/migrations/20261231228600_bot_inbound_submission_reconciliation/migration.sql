-- Texto exacto na fronteira de submissão, para reconciliar entregas cuja
-- confirmação do provider se perdeu. Limpo quando o resultado fica certo.
ALTER TABLE "bot_inbound_receipts" ADD COLUMN "replyText" TEXT;

-- Prova persistente de uma rejeição definitiva do provider. Permite ao
-- fecho terminal distinguir trabalho esgotado de trabalho que deve voltar
-- a ser elegível para uma nova tentativa.
ALTER TABLE "bot_ai_reply_sequence_messages" ADD COLUMN "submissionRejectedAt" TIMESTAMPTZ;
