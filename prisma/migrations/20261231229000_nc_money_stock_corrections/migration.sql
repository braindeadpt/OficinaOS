-- AlterTable
ALTER TABLE "sale_items" ADD COLUMN "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "stock_movements" ADD COLUMN "tradeInId" TEXT;

-- CreateIndex
CREATE INDEX "stock_movements_tradeInId_idx" ON "stock_movements"("tradeInId");

-- AddForeignKey
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_tradeInId_fkey" FOREIGN KEY ("tradeInId") REFERENCES "trade_ins"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
