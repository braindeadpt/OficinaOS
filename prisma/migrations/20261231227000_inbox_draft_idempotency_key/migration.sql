-- Chave de idempotência gerada no browser para o envio manual na caixa de
-- entrada. NULL em rascunhos antigos/gerados por MCP; valores repetidos são
-- tratados como a mesma ação de envio.
ALTER TABLE "inbox_drafts" ADD COLUMN "idempotencyKey" TEXT;

CREATE UNIQUE INDEX "inbox_drafts_idempotencyKey_key" ON "inbox_drafts"("idempotencyKey");
