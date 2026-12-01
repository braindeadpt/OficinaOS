-- Data efetiva em que a reparação foi cancelada. O inventário anual precisa
-- deste timestamp para saber se uma retoma ainda estava consumida na data de
-- referência; updatedAt não é suficiente como fonte histórica futura.

ALTER TABLE "jobs"
ADD COLUMN IF NOT EXISTS "cancelledAt" TIMESTAMPTZ;

UPDATE "jobs" AS j
SET "cancelledAt" = c."createdAt"
FROM (
  SELECT DISTINCT ON ("jobId") "jobId", "createdAt"
  FROM "audit_logs"
  WHERE action = 'STATUS_CHANGED'
    AND "toValue" = 'CANCELLED'
  ORDER BY "jobId", "createdAt" ASC
) AS c
WHERE j.id = c."jobId"
  AND j.status = 'CANCELLED';

UPDATE "jobs"
SET "cancelledAt" = "updatedAt"
WHERE status = 'CANCELLED'
  AND "cancelledAt" IS NULL;
