-- Cache persistente da verificação de atualizações: sobrevive a restarts e
-- preserva o último resultado conhecido quando o GitHub responde 403/429.
CREATE TABLE IF NOT EXISTS "app_update_cache" (
  "id" TEXT NOT NULL,
  "latest" TEXT,
  "releaseUrl" TEXT,
  "etag" TEXT,
  "checkedAt" TIMESTAMPTZ,
  "nextCheckAt" TIMESTAMPTZ NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "app_update_cache_pkey" PRIMARY KEY ("id")
);
