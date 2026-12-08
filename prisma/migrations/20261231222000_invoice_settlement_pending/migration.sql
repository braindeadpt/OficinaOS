-- Liquidação fiscal pendente de documentos já emitidos. É aditiva e segura
-- para bases existentes: o default false significa apenas «nada pendente».
ALTER TABLE "jobs"
  ADD COLUMN IF NOT EXISTS "invoiceSettlementPending" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "invoiceSettlementOutcomeUnknown" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "sales"
  ADD COLUMN IF NOT EXISTS "invoiceSettlementPending" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "invoiceSettlementOutcomeUnknown" BOOLEAN NOT NULL DEFAULT false;
