import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REQUIRE_ENCRYPTION_DEFAULT =
  /BACKUP_REQUIRE_ENCRYPTION="\$\{BACKUP_REQUIRE_ENCRYPTION:-true\}"/;
const PGUSER_OFICINAOS = /PGUSER="\$\{PGUSER:-oficinaos\}"/;
const PGUSER_REPARILO = /PGUSER="\$\{PGUSER:-reparilo\}"/;

describe("BACKUP_REQUIRE_ENCRYPTION default", () => {
  it("defaults to true in db-backup.sh", () => {
    const script = readFileSync(
      resolve(process.cwd(), "scripts/db-backup.sh"),
      "utf8"
    );
    expect(script).toMatch(REQUIRE_ENCRYPTION_DEFAULT);
  });

  it("defaults Postgres credentials to oficinaos in backup/restore scripts", () => {
    for (const file of [
      "scripts/db-backup.sh",
      "scripts/db-restore.sh",
      "scripts/db-restore-check.sh",
    ]) {
      const script = readFileSync(resolve(process.cwd(), file), "utf8");
      expect(script).toMatch(PGUSER_OFICINAOS);
      expect(script).not.toMatch(PGUSER_REPARILO);
    }
  });
});
