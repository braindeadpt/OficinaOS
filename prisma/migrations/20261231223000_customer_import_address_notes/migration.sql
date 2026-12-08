-- Migração aditiva para a fase 1 do importador: morada e notas dos clientes.
ALTER TABLE "customers"
  ADD COLUMN IF NOT EXISTS "address" TEXT,
  ADD COLUMN IF NOT EXISTS "notes" TEXT;
