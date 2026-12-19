# Upgrade notes — Postgres credentials & backup encryption

## Breaking: Docker Postgres defaults `reparilo` → `oficinaos`

New installs use:

| Variable | Default |
|----------|---------|
| `POSTGRES_USER` | `oficinaos` |
| `POSTGRES_PASSWORD` | `oficinaos` |
| `POSTGRES_DB` | `oficinaos` |
| `DATABASE_URL` | `postgresql://oficinaos:oficinaos@db:5432/oficinaos` |

**Existing Docker volumes** were initialized with the legacy `reparilo` role/database.
Postgres does **not** rename the bootstrap role when you change compose defaults — a
fresh `POSTGRES_USER` against an old volume leaves the app unable to connect.

### Keep an existing volume (recommended for upgrades)

Pin the legacy credentials in `.env` (or override compose `environment`):

```env
POSTGRES_USER=reparilo
POSTGRES_PASSWORD=reparilo
POSTGRES_DB=reparilo
DATABASE_URL=postgresql://reparilo:reparilo@db:5432/reparilo
```

And align the `db-backup` sidecar (`PGUSER` / `PGPASSWORD` / `PGDATABASE`) the same way.

### Migrate to `oficinaos` (optional)

1. Take a backup (`docker compose exec db-backup …` or `pg_dump`).
2. Stop stack, remove the `pgdata` volume (destructive).
3. Start with the new defaults and restore the dump into `oficinaos`.

## Breaking: `BACKUP_REQUIRE_ENCRYPTION` defaults to `true`

`scripts/db-backup.sh` now requires `BACKUP_AGE_PUBLIC_KEY` unless you explicitly set:

```env
BACKUP_REQUIRE_ENCRYPTION=false
```

Hosted ponto installs already force encryption. Local/dev without an age key must
set the override consciously or generate a key pair (see `.env.example`).

## SETUP_TOKEN query string removed from the API

`GET /api/setup/status?token=…` no longer grants access. Send `x-setup-token` (the
SPA `/setup?token=…` bookmark still works — it reads the query and sends the header).
An empty `x-setup-token` header does **not** fall back to a body token.
