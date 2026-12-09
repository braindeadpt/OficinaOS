#!/usr/bin/env bun

/**
 * Fails when a PR adds a migration whose 14-digit timestamp is repeated —
 * on the base branch or in the same PR — or when the new migration sorts
 * before the newest migration already on the base branch. Legacy duplicate
 * pairs that predate this check are exempt (we never rename migrations).
 *
 * Usage: bun scripts/check-migration-timestamps.ts [base-ref] [head-ref]
 * CI passes the PR base/head SHAs. `--self-test` exercises one passing case and
 * the duplicate/ordering failures in a temporary git repository.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MIGRATION_FILE_RE =
  /^prisma\/migrations\/(\d{14})_[^/]+\/migration\.sql$/;
const SCRIPT_PATH = join(import.meta.dir, "check-migration-timestamps.ts");

interface MigrationEntry {
  name: string;
  timestamp: string;
}

function git(args: string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`
    );
  }
  return result.stdout;
}

function parseMigrationEntries(output: string): MigrationEntry[] {
  const entries = new Map<string, MigrationEntry>();
  for (const line of output.split("\n")) {
    const path = line.trim();
    const match = MIGRATION_FILE_RE.exec(path);
    if (!match) {
      continue;
    }
    const name = path.split("/")[2];
    entries.set(name, { name, timestamp: match[1] });
  }
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function migrationEntriesAt(ref: string, cwd: string): MigrationEntry[] {
  return parseMigrationEntries(
    git(["ls-tree", "-r", "--name-only", ref, "--", "prisma/migrations"], cwd)
  );
}

function addedMigrationEntries(
  baseRef: string,
  headRef: string,
  cwd: string
): MigrationEntry[] {
  return parseMigrationEntries(
    git(
      [
        "diff",
        "--no-renames",
        "--name-only",
        "--diff-filter=A",
        baseRef,
        headRef,
        "--",
        "prisma/migrations",
      ],
      cwd
    )
  );
}

function checkMigrationTimestamps(
  baseRef: string,
  headRef: string,
  cwd: string
): { addedCount: number; failures: string[] } {
  const baseEntries = migrationEntriesAt(baseRef, cwd);
  const addedEntries = addedMigrationEntries(baseRef, headRef, cwd);
  const baseTimestamps = new Set(baseEntries.map((entry) => entry.timestamp));
  const newestBaseTimestamp = [...baseTimestamps].sort().at(-1) ?? null;
  const seenNew = new Map<string, string>();
  const failures: string[] = [];

  for (const entry of addedEntries) {
    if (baseTimestamps.has(entry.timestamp)) {
      failures.push(
        `${entry.name} reuses timestamp ${entry.timestamp} already present on ${baseRef}`
      );
    }
    const previousNew = seenNew.get(entry.timestamp);
    if (previousNew) {
      failures.push(
        `${entry.name} and ${previousNew} share timestamp ${entry.timestamp}`
      );
    } else {
      seenNew.set(entry.timestamp, entry.name);
    }
    if (
      newestBaseTimestamp &&
      entry.timestamp < newestBaseTimestamp &&
      !baseTimestamps.has(entry.timestamp)
    ) {
      failures.push(
        `${entry.name} sorts before the newest base migration (${newestBaseTimestamp})`
      );
    }
  }

  return { addedCount: addedEntries.length, failures };
}

function writeMigration(repo: string, name: string) {
  const dir = join(repo, "prisma", "migrations", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "migration.sql"), "-- self-test\n");
}

function commitMigrations(repo: string, message: string): string {
  git(["add", "prisma"], repo);
  git(["commit", "-qm", message], repo);
  return git(["rev-parse", "HEAD"], repo).trim();
}

function runCheck(repo: string, base: string, head: string) {
  return spawnSync(process.execPath, [SCRIPT_PATH, base, head], {
    cwd: repo,
    encoding: "utf8",
  });
}

function assertSelfTestOutput(
  label: string,
  output: string,
  expected: string[]
) {
  for (const needle of expected) {
    if (!output.includes(needle)) {
      throw new Error(
        `self-test: ${label} output is missing ${JSON.stringify(needle)}:\n${output}`
      );
    }
  }
}

function selfTest() {
  const tmp = mkdtempSync(join(tmpdir(), "migration-timestamps-"));
  try {
    const repo = join(tmp, "repo");
    git(["init", "-q", repo], tmp);
    git(["config", "user.email", "ci@example.invalid"], repo);
    git(["config", "user.name", "CI"], repo);

    // Two legacy directories share a timestamp on purpose: old duplicates
    // predate the guard and must never fail it.
    writeMigration(repo, "20261231220000_legacy_a");
    writeMigration(repo, "20261231220000_legacy_b");
    writeMigration(repo, "20261231225000_base");
    const base = commitMigrations(repo, "base");

    git(["checkout", "-qb", "pass"], repo);
    writeMigration(repo, "20261231226000_new");
    const passHead = commitMigrations(repo, "pass");
    const pass = runCheck(repo, base, passHead);
    if (pass.status !== 0) {
      throw new Error(
        `self-test: the valid case should pass:\n${pass.stdout}${pass.stderr}`
      );
    }

    git(["checkout", "-qb", "fail-duplicates", base], repo);
    writeMigration(repo, "20261231225000_repeated");
    writeMigration(repo, "20261231227000_duplicate_a");
    writeMigration(repo, "20261231227000_duplicate_b");
    const duplicateHead = commitMigrations(repo, "duplicates");
    const duplicates = runCheck(repo, base, duplicateHead);
    if (duplicates.status === 0) {
      throw new Error("self-test: duplicate timestamps should fail");
    }
    assertSelfTestOutput(
      "duplicates",
      `${duplicates.stdout}${duplicates.stderr}`,
      ["20261231225000_repeated", "20261231227000_duplicate_b"]
    );

    git(["checkout", "-qb", "fail-ordering", base], repo);
    writeMigration(repo, "20261231224000_before_base");
    const orderingHead = commitMigrations(repo, "ordering");
    const ordering = runCheck(repo, base, orderingHead);
    if (ordering.status === 0) {
      throw new Error("self-test: an earlier timestamp should fail");
    }
    assertSelfTestOutput(
      "ordering",
      `${ordering.stdout}${ordering.stderr}`,
      ["sorts before the newest base migration"]
    );

    console.log("migration timestamp guard self-test: ok");
  } finally {
    rmSync(tmp, { force: true, recursive: true });
  }
}

if (process.argv[2] === "--self-test") {
  selfTest();
} else {
  const baseRef = process.argv[2] ?? "origin/main";
  const headRef = process.argv[3] ?? "HEAD";
  try {
    const result = checkMigrationTimestamps(baseRef, headRef, process.cwd());
    if (result.failures.length > 0) {
      console.error("Invalid Prisma migration timestamps:");
      for (const failure of result.failures) {
        console.error(`  - ${failure}`);
      }
      process.exit(1);
    }
    console.log(`Migration timestamps OK (${result.addedCount} new).`);
  } catch (error) {
    console.error(
      `Cannot check migration timestamps: ${error instanceof Error ? error.message : String(error)}`
    );
    console.error("Fetch the base ref first (git fetch origin main).");
    process.exit(2);
  }
}
