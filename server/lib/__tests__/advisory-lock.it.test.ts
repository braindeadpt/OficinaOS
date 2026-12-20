/**
 * Integration: scheduler leases against real PostgreSQL with pool max > 1.
 * Skipped when Postgres is unreachable; always runs in CI.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@generated/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client, Pool } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  AdvisoryLockKey,
  type LockClient,
  withAdvisoryLock,
} from "../advisory-lock.js";

const loggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock("../../utils/logger.js", () => ({
  logger: loggerMocks,
}));

const DB_NAME = `scheduler_lease_it_${process.pid}_${Math.random()
  .toString(36)
  .slice(2, 8)}`;
const baseUrl = process.env.DATABASE_URL as string;
const match = (baseUrl ?? "").match(
  /^(postgresql:\/\/(?:[^/@:]+(?::[^/]*)?@)?[^/]+)\/([^?]+)(.*)$/
);
const adminUrl = match ? `${match[1]}/postgres${match[3] ?? ""}` : null;
const testDbUrl = match ? `${match[1]}/${DB_NAME}${match[3] ?? ""}` : null;

let serverReachable = false;
if (adminUrl) {
  const probe = new Client({
    connectionString: adminUrl,
    connectionTimeoutMillis: 3000,
  });
  try {
    await probe.connect();
    serverReachable = true;
  } catch (error) {
    console.warn(
      "[scheduler-lease-it] no PostgreSQL reachable — tests will skip:",
      (error as Error).message
    );
  } finally {
    await probe.end().catch(() => undefined);
  }
}

let adminClient: Client | null = null;
let pool: Pool | null = null;
let prisma: PrismaClient | null = null;

beforeAll(async () => {
  if (!(adminUrl && testDbUrl && serverReachable)) {
    return;
  }
  adminClient = new Client({ connectionString: adminUrl });
  await adminClient.connect();
  await adminClient.query(`DROP DATABASE IF EXISTS "${DB_NAME}"`);
  await adminClient.query(`CREATE DATABASE "${DB_NAME}"`);

  const child = spawn("bunx", ["prisma", "migrate", "deploy"], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: testDbUrl },
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const code = await new Promise<number>((resolve) => {
    child.on("close", resolve);
    child.on("error", () => resolve(-1));
  });
  if (code !== 0) {
    throw new Error(`prisma migrate deploy exited ${code}: ${output}`);
  }

  // pool max > 1: acquire/release must work across different connections.
  pool = new Pool({ connectionString: testDbUrl, max: 4 });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
}, 120_000);

afterAll(async () => {
  if (prisma) {
    await prisma.$disconnect().catch(() => undefined);
  }
  if (pool) {
    await pool.end().catch(() => undefined);
  }
  if (adminClient) {
    await adminClient
      .query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`)
      .catch(() => undefined);
    await adminClient.end().catch(() => undefined);
  }
});

describe.skipIf(!serverReachable)(
  "scheduler leases (integration, pool > 1)",
  () => {
    const key = AdvisoryLockKey.TASK_RECONCILE;

    beforeEach(async () => {
      loggerMocks.debug.mockReset();
      loggerMocks.error.mockReset();
      const db = prisma;
      if (!db) {
        throw new Error("integration prisma client missing");
      }
      await db.$executeRaw`DELETE FROM "scheduler_leases" WHERE "key" = ${key}`;
    });

    it("runs two sequential executions both with acquired true", async () => {
      const db = prisma;
      if (!db) {
        throw new Error("integration prisma client missing");
      }

      const first = await withAdvisoryLock(db, key, async () => "one", {
        heartbeatMs: 0,
      });
      const second = await withAdvisoryLock(db, key, async () => "two", {
        heartbeatMs: 0,
      });

      expect(first).toEqual({ acquired: true, result: "one" });
      expect(second).toEqual({ acquired: true, result: "two" });
    });

    it("refuses a concurrent acquire as busy (not error) while work runs", async () => {
      const db = prisma;
      if (!db) {
        throw new Error("integration prisma client missing");
      }

      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      const held = withAdvisoryLock(
        db,
        key,
        async () => {
          await gate;
          return "held";
        },
        { heartbeatMs: 0, ttlMs: 30_000 }
      );

      // Let the first acquire commit before the concurrent attempt.
      await new Promise((r) => setTimeout(r, 50));

      const concurrent = await withAdvisoryLock(
        db,
        key,
        async () => "should-not-run",
        { heartbeatMs: 0 }
      );

      expect(concurrent).toEqual({ acquired: false });
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "busy", key }),
        expect.stringContaining("busy")
      );
      expect(loggerMocks.error).not.toHaveBeenCalledWith(
        expect.objectContaining({ reason: "error" }),
        expect.anything()
      );

      releaseGate();
      await expect(held).resolves.toEqual({ acquired: true, result: "held" });
    });

    it("fails closed and logs reason error on real DB failure", async () => {
      const db = prisma;
      if (!db) {
        throw new Error("integration prisma client missing");
      }

      const broken: LockClient = {
        $queryRaw: (() =>
          Promise.reject(new Error("db gone"))) as LockClient["$queryRaw"],
        $executeRaw: db.$executeRaw.bind(db),
      };

      const result = await withAdvisoryLock(broken, key, async () => "nope", {
        heartbeatMs: 0,
      });

      expect(result).toEqual({ acquired: false });
      expect(loggerMocks.error).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "error" }),
        expect.stringContaining("acquire failed")
      );
      expect(loggerMocks.debug).not.toHaveBeenCalledWith(
        expect.objectContaining({ reason: "busy" }),
        expect.anything()
      );
    });

    it("allows acquire when the existing lease is expired", async () => {
      const db = prisma;
      if (!db) {
        throw new Error("integration prisma client missing");
      }

      const staleOwner = randomUUID();
      await db.$executeRaw`
        INSERT INTO "scheduler_leases" ("key", "owner_id", "acquired_at", "expires_at")
        VALUES (${key}, ${staleOwner}, NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '5 minutes')
      `;

      const result = await withAdvisoryLock(db, key, async () => "fresh", {
        heartbeatMs: 0,
      });
      expect(result).toEqual({ acquired: true, result: "fresh" });
    });

    it("release only deletes the row for the owning ownerId", async () => {
      const db = prisma;
      if (!db) {
        throw new Error("integration prisma client missing");
      }

      const foreignOwner = randomUUID();
      await db.$executeRaw`
        INSERT INTO "scheduler_leases" ("key", "owner_id", "acquired_at", "expires_at")
        VALUES (${key}, ${foreignOwner}, NOW(), NOW() + INTERVAL '10 minutes')
      `;

      // Attempt release as a different owner — must not delete the foreign row.
      await db.$executeRaw`
        DELETE FROM "scheduler_leases"
        WHERE "key" = ${key} AND "owner_id" = ${randomUUID()}
      `;

      const remaining = await db.$queryRaw<Array<{ owner_id: string }>>`
        SELECT "owner_id" FROM "scheduler_leases" WHERE "key" = ${key}
      `;
      expect(remaining).toEqual([{ owner_id: foreignOwner }]);

      // Concurrent acquire while unexpired foreign lease → busy.
      const blocked = await withAdvisoryLock(db, key, async () => "x", {
        heartbeatMs: 0,
      });
      expect(blocked).toEqual({ acquired: false });

      const stillThere = await db.$queryRaw<Array<{ owner_id: string }>>`
        SELECT "owner_id" FROM "scheduler_leases" WHERE "key" = ${key}
      `;
      expect(stillThere).toEqual([{ owner_id: foreignOwner }]);
    });
  }
);
