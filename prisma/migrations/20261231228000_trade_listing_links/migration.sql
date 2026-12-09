-- Ligação local idempotente entre uma ficha/retoma e o anúncio Trade.
-- Não guarda token, dados do cliente nem IMEI — só a correspondência e o
-- último estado conhecido do anúncio.
CREATE TYPE "TradeListingSourceType" AS ENUM ('JOB', 'TRADE_IN');

CREATE TABLE IF NOT EXISTS "trade_listing_links" (
  "id" TEXT NOT NULL,
  "sourceType" "TradeListingSourceType" NOT NULL,
  "sourceId" TEXT NOT NULL,
  "externalRef" VARCHAR(120) NOT NULL,
  "listingId" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ NOT NULL,
  "lastSyncedAt" TIMESTAMPTZ,

  CONSTRAINT "trade_listing_links_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "trade_listing_links_externalRef_key" ON "trade_listing_links"("externalRef");
CREATE UNIQUE INDEX IF NOT EXISTS "trade_listing_links_sourceType_sourceId_key" ON "trade_listing_links"("sourceType", "sourceId");
CREATE INDEX IF NOT EXISTS "trade_listing_links_listingId_idx" ON "trade_listing_links"("listingId");
