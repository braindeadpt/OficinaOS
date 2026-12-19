-- Inventory/consumption joins on job_parts.partId; hot FK without an index.
CREATE INDEX "job_parts_partId_idx" ON "job_parts"("partId");
