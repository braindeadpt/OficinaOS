-- Código do cliente InvoiceXpress atualmente em uso para este cliente da
-- app. Quando o NIF muda depois de o cliente já ter documentos emitidos, a
-- faturação certificada não permite alterá-lo na entidade (SAF-T ficaria
-- inconsistente) — emite-se com um cliente novo de código sufixado
-- (OFX-<id>-2, -3, …) e esse código fica guardado aqui para as próximas.
ALTER TABLE "customers" ADD COLUMN "invoicingClientCode" TEXT;
