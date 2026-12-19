-- Additive FK indexes from the OficinaOS audit (Sprint 4).
-- Non-destructive: CREATE INDEX only; safe for existing data.

CREATE INDEX IF NOT EXISTS "intake_requests_jobId_idx" ON "intake_requests"("jobId");

CREATE INDEX IF NOT EXISTS "notification_outbox_jobId_idx" ON "notification_outbox"("jobId");

CREATE INDEX IF NOT EXISTS "trade_ins_customerId_idx" ON "trade_ins"("customerId");
CREATE INDEX IF NOT EXISTS "trade_ins_createdById_idx" ON "trade_ins"("createdById");

CREATE INDEX IF NOT EXISTS "workshop_tasks_assigneeId_idx" ON "workshop_tasks"("assigneeId");
CREATE INDEX IF NOT EXISTS "workshop_tasks_createdById_idx" ON "workshop_tasks"("createdById");

CREATE INDEX IF NOT EXISTS "inbox_conversations_customerId_idx" ON "inbox_conversations"("customerId");
