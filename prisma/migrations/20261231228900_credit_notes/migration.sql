-- Notas de crédito locais: registo da operação de devolução/correção sobre
-- uma venda ou reparação faturada. O documento fiscal vive no serviço de
-- faturação via Cloud; aqui ficam a seleção, o motivo, o estado da emissão
-- e os efeitos locais (stock e caixa), registados uma única vez.
CREATE TABLE "credit_notes" (
  "id" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "saleId" TEXT,
  "jobId" TEXT,
  "reason" TEXT NOT NULL,
  "lines" JSONB NOT NULL,
  "creditTotalCents" INTEGER NOT NULL,
  "originalDocId" TEXT NOT NULL,
  "originalDocType" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'issuing',
  "creditDocId" TEXT,
  "creditDocNumber" TEXT,
  "creditIssuanceId" TEXT,
  "returnStock" BOOLEAN NOT NULL DEFAULT false,
  "refundMethod" TEXT,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "credit_notes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "credit_notes_reference_key" ON "credit_notes"("reference");
CREATE INDEX "credit_notes_saleId_idx" ON "credit_notes"("saleId");
CREATE INDEX "credit_notes_jobId_idx" ON "credit_notes"("jobId");

ALTER TABLE "credit_notes" ADD CONSTRAINT "credit_notes_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "credit_notes" ADD CONSTRAINT "credit_notes_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "credit_notes" ADD CONSTRAINT "credit_notes_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
