-- Fornecedor de faturação configurável. Hoje só "invoicexpress" é aceite;
-- a coluna nasce com default e sem reescrever linhas existentes.

ALTER TABLE "shop_settings"
ADD COLUMN IF NOT EXISTS "invoicingProvider" TEXT NOT NULL DEFAULT 'invoicexpress';
