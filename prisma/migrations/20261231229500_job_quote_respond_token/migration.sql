-- Single-use public respond token per quote (cleared atomically on reply).
ALTER TABLE "job_quotes" ADD COLUMN "respondToken" TEXT;

CREATE UNIQUE INDEX "job_quotes_respondToken_key" ON "job_quotes"("respondToken");
