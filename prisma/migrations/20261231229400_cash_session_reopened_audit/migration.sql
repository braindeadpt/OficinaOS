-- Archive prior cash-session close data on reopen via AuditLog.
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'CASH_SESSION_REOPENED';
