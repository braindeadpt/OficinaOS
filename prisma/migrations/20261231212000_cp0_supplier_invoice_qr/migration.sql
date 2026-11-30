-- CP0 — importação de faturas de fornecedor pelo QR da AT.
-- Aditivo e idempotente: a fatura importada, as linhas de conferência e a
-- memória fornecedor+referência→peça ficam na loja; anexos ficam no volume
-- local de uploads, nunca na Cloud.

ALTER TABLE "stock_movements"
ADD COLUMN IF NOT EXISTS "supplierInvoiceId" TEXT;

CREATE TABLE IF NOT EXISTS "supplier_invoices" (
    "id" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "supplierTaxId" TEXT NOT NULL,
    "supplierName" TEXT NOT NULL,
    "documentType" TEXT NOT NULL,
    "documentNumber" TEXT NOT NULL,
    "documentNumberNormalized" TEXT NOT NULL,
    "documentDate" TIMESTAMPTZ NOT NULL,
    "atcud" TEXT,
    "buyerTaxId" TEXT,
    "rawQr" TEXT,
    "notSubjectAmount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "stampTax" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "totalNet" DECIMAL(14,2) NOT NULL,
    "totalTax" DECIMAL(14,2) NOT NULL,
    "totalGross" DECIMAL(14,2) NOT NULL,
    "shippingNet" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "shippingTax" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "withholdingTax" DECIMAL(14,2),
    "taxBreakdown" JSONB NOT NULL,
    "attachmentPath" TEXT,
    "attachmentMime" TEXT,
    "attachmentName" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supplier_invoices_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "supplier_invoice_lines" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "partId" TEXT,
    "partName" TEXT NOT NULL,
    "supplierReference" TEXT,
    "quantity" INTEGER NOT NULL,
    "unitCost" DECIMAL(10,2) NOT NULL,
    "discountPercent" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "vatRate" DECIMAL(5,2) NOT NULL,
    "lineNet" DECIMAL(14,2) NOT NULL,
    "lineTax" DECIMAL(14,2) NOT NULL,
    "isShipping" BOOLEAN NOT NULL DEFAULT false,
    "stockMovementId" TEXT,

    CONSTRAINT "supplier_invoice_lines_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "supplier_part_references" (
    "id" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "supplierReference" TEXT NOT NULL,
    "partId" TEXT NOT NULL,
    "lastUsedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "supplier_part_references_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "supplier_invoices_supplierTaxId_documentNumberNormalized_key"
ON "supplier_invoices"("supplierTaxId", "documentNumberNormalized");
CREATE INDEX IF NOT EXISTS "supplier_invoices_supplierId_createdAt_idx"
ON "supplier_invoices"("supplierId", "createdAt");
CREATE INDEX IF NOT EXISTS "supplier_invoices_createdAt_idx"
ON "supplier_invoices"("createdAt");
CREATE INDEX IF NOT EXISTS "supplier_invoice_lines_invoiceId_idx"
ON "supplier_invoice_lines"("invoiceId");
CREATE INDEX IF NOT EXISTS "supplier_invoice_lines_partId_idx"
ON "supplier_invoice_lines"("partId");
CREATE UNIQUE INDEX IF NOT EXISTS "supplier_invoice_lines_stockMovementId_key"
ON "supplier_invoice_lines"("stockMovementId");
CREATE UNIQUE INDEX IF NOT EXISTS "supplier_part_references_supplierId_supplierReference_key"
ON "supplier_part_references"("supplierId", "supplierReference");
CREATE INDEX IF NOT EXISTS "supplier_part_references_partId_idx"
ON "supplier_part_references"("partId");
CREATE INDEX IF NOT EXISTS "stock_movements_supplierInvoiceId_idx"
ON "stock_movements"("supplierInvoiceId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supplier_invoices_supplierId_fkey' AND conrelid = 'supplier_invoices'::regclass) THEN
    ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supplier_invoices_createdById_fkey' AND conrelid = 'supplier_invoices'::regclass) THEN
    ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supplier_invoice_lines_invoiceId_fkey' AND conrelid = 'supplier_invoice_lines'::regclass) THEN
    ALTER TABLE "supplier_invoice_lines" ADD CONSTRAINT "supplier_invoice_lines_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "supplier_invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supplier_invoice_lines_partId_fkey' AND conrelid = 'supplier_invoice_lines'::regclass) THEN
    ALTER TABLE "supplier_invoice_lines" ADD CONSTRAINT "supplier_invoice_lines_partId_fkey" FOREIGN KEY ("partId") REFERENCES "parts_catalog"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supplier_invoice_lines_stockMovementId_fkey' AND conrelid = 'supplier_invoice_lines'::regclass) THEN
    ALTER TABLE "supplier_invoice_lines" ADD CONSTRAINT "supplier_invoice_lines_stockMovementId_fkey" FOREIGN KEY ("stockMovementId") REFERENCES "stock_movements"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supplier_part_references_supplierId_fkey' AND conrelid = 'supplier_part_references'::regclass) THEN
    ALTER TABLE "supplier_part_references" ADD CONSTRAINT "supplier_part_references_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "suppliers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supplier_part_references_partId_fkey' AND conrelid = 'supplier_part_references'::regclass) THEN
    ALTER TABLE "supplier_part_references" ADD CONSTRAINT "supplier_part_references_partId_fkey" FOREIGN KEY ("partId") REFERENCES "parts_catalog"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_movements_supplierInvoiceId_fkey' AND conrelid = 'stock_movements'::regclass) THEN
    ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_supplierInvoiceId_fkey" FOREIGN KEY ("supplierInvoiceId") REFERENCES "supplier_invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
