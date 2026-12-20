-- Multi-instance scheduler leases (TTL + owner-scoped release).
CREATE TABLE "scheduler_leases" (
    "key" INTEGER NOT NULL,
    "owner_id" VARCHAR(64) NOT NULL,
    "acquired_at" TIMESTAMPTZ NOT NULL,
    "expires_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "scheduler_leases_pkey" PRIMARY KEY ("key")
);
