/**
 * FX1 integration tests against a temporary PostgreSQL database: runtime
 * weighted cost, frozen cost at use, and the migration backfill itself.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { PrismaClient } from "@generated/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { FastifyInstance } from "fastify";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { add as addJobPart } from "../services/job-parts.service.js";
import { create as createSale } from "../services/sale.service.js";
import { recordPurchase } from "../services/stock-movement.service.js";

const TRAILING_SEMICOLON_RE = /;\s*$/;

const DB_NAME = `fx1_it_${process.pid}_${Math.random()
  .toString(36)
  .slice(2, 8)}`;

const baseUrl = process.env.DATABASE_URL as string;
const m = (baseUrl ?? "").match(
  /^(postgresql:\/\/(?:[^/@:]+(?::[^/]*)?@)?[^/]+)\/([^?]+)(.*)$/
);
const adminUrl = m ? `${m[1]}/postgres${m[3] ?? ""}` : null;
const testDbUrl = m ? `${m[1]}/${DB_NAME}${m[3] ?? ""}` : null;

let serverReachable = false;
if (m && adminUrl) {
  const probe = new Client({
    connectionString: adminUrl,
    connectionTimeoutMillis: 3000,
  });
  try {
    await probe.connect();
    serverReachable = true;
  } catch (err) {
    console.warn(
      "[fx1-it] no PostgreSQL reachable — tests will skip:",
      (err as Error).message
    );
  } finally {
    await probe.end().catch(() => {
      // best-effort probe teardown
    });
  }
}

let adminClient: Client | null = null;
let prisma: PrismaClient | null = null;

const run = async (
  command: string,
  args: string[]
): Promise<{ code: number; output: string }> => {
  const child = spawn(command, args, {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: testDbUrl as string },
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (c: Buffer) => (output += c.toString()));
  child.stderr?.on("data", (c: Buffer) => (output += c.toString()));
  const code = await new Promise<number>((resolve) => {
    child.on("close", resolve);
    child.on("error", () => resolve(-1));
  });
  return { code, output };
};

const db = (): PrismaClient => {
  if (!prisma) {
    throw new Error("integration prisma client missing — beforeAll failed?");
  }
  return prisma;
};

beforeAll(async () => {
  if (!(adminUrl && testDbUrl && serverReachable)) {
    return;
  }
  adminClient = new Client({ connectionString: adminUrl });
  await adminClient.connect();
  await adminClient.query(`DROP DATABASE IF EXISTS "${DB_NAME}"`);
  await adminClient.query(`CREATE DATABASE "${DB_NAME}"`);

  const migrate = await run("bunx", ["prisma", "migrate", "deploy"]);
  if (migrate.code !== 0) {
    console.error(`[fx1-it] migrate output:\n${migrate.output}`);
    throw new Error(`prisma migrate deploy exited with ${migrate.code}`);
  }

  prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: testDbUrl }),
  });
}, 120_000);

afterAll(async () => {
  if (prisma) {
    await prisma.$disconnect().catch(() => {
      // best-effort
    });
  }
  if (adminClient) {
    await adminClient
      .query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`)
      .catch(() => {
        // best-effort
      });
    await adminClient.end().catch(() => {
      // best-effort
    });
  }
});

const createUser = async (tag: string) =>
  await db().user.create({
    data: {
      email: `fx1-${tag}@test.local`,
      name: `FX1 ${tag}`,
      role: "OWNER",
      username: `fx1-${tag}`,
    },
  });

const createPart = async (tag: string, stockQuantity = 0) =>
  await db().partsCatalog.create({
    data: {
      category: "SCREEN",
      code: `P-FX1-${tag}`,
      defaultPrice: 100,
      name: `Part-${tag}`,
      stockQuantity,
    },
  });

const decimal = (value: unknown): number => Number(value);

describe.skipIf(!serverReachable)("FX1 cost foundation (integration)", () => {
  it("calculates weighted cost: 3 in stock at 8 € plus 2 at 10 € becomes 8.80 €", async () => {
    const user = await createUser("weighted");
    const part = await createPart("weighted");

    await recordPurchase(db(), part.id, { quantity: 3, unitCost: 8 }, user.id);
    const result = await recordPurchase(
      db(),
      part.id,
      { quantity: 2, unitCost: 10 },
      user.id
    );

    expect(result?.costPrice).toBeCloseTo(8.8, 2);
    const reloaded = await db().partsCatalog.findUniqueOrThrow({
      where: { id: part.id },
    });
    expect(decimal(reloaded.costPrice)).toBeCloseTo(8.8, 2);
    expect(reloaded.stockQuantity).toBe(5);
  });

  it("uses the purchase cost when stock is zero or negative", async () => {
    const user = await createUser("nonpositive");
    const part = await createPart("nonpositive", -1);
    await db().partsCatalog.update({
      data: { costPrice: 8 },
      where: { id: part.id },
    });

    const result = await recordPurchase(
      db(),
      part.id,
      { quantity: 2, unitCost: 10 },
      user.id
    );

    expect(result?.costPrice).toBe(10);
  });

  it("freezes job and sale costs when used, independent of later purchases", async () => {
    const user = await createUser("frozen");
    const customer = await db().customer.create({
      data: { name: "Cliente frozen", phone: "+351910000001" },
    });
    const brand = await db().brand.create({ data: { name: "Brand-frozen" } });
    const device = await db().device.create({
      data: { brandId: brand.id, model: "Model-frozen" },
    });
    const part = await createPart("frozen", 10);
    await db().partsCatalog.update({
      data: { costPrice: 8 },
      where: { id: part.id },
    });
    const job = await db().job.create({
      data: {
        accessCode: "ac-frozen",
        createdById: user.id,
        customerId: customer.id,
        deviceId: device.id,
        jobCode: "R-2026-frozen",
        reportedProblem: "ecrã partido",
        status: "IN_REPAIR",
      },
    });

    const added = await addJobPart(
      db(),
      job.id,
      {
        category: "SCREEN",
        partId: part.id,
        partName: part.name,
        quantity: 1,
        unitPrice: 100,
      },
      user.id
    );
    if (!added || "error" in added) {
      throw new Error("job part was not created");
    }

    const app = {
      log: { warn: () => undefined },
    } as unknown as FastifyInstance;
    const sale = await createSale(
      db(),
      app,
      {
        items: [
          {
            category: "SCREEN",
            name: part.name,
            partId: part.id,
            quantity: 1,
            unitPrice: 100,
          },
        ],
        payments: [{ amount: 100, method: "CASH" }],
      },
      user.id
    );

    await recordPurchase(db(), part.id, { quantity: 5, unitCost: 20 }, user.id);

    const jobPart = await db().jobPart.findFirstOrThrow({
      where: { jobId: job.id, partId: part.id },
    });
    const saleItem = await db().saleItem.findFirstOrThrow({
      where: { saleId: sale.id, partId: part.id },
    });
    const reloaded = await db().partsCatalog.findUniqueOrThrow({
      where: { id: part.id },
    });

    expect(decimal(jobPart.unitCostAtUse)).toBe(8);
    expect(decimal(saleItem.unitCostAtUse)).toBe(8);
    expect(decimal(reloaded.costPrice)).toBeGreaterThan(8);
  });

  it("backfills weighted cost from the StockMovement history", async () => {
    const user = await createUser("backfill");
    const part = await createPart("backfill", 4);
    const movement = (
      type: "PURCHASE" | "CONSUMPTION",
      quantity: number,
      balanceAfter: number,
      unitCost: number | null,
      createdAt: Date
    ) =>
      db().stockMovement.create({
        data: {
          balanceAfter,
          createdAt,
          createdById: user.id,
          partId: part.id,
          quantity,
          type,
          unitCost,
        },
      });

    const base = new Date("2026-01-01T10:00:00Z");
    await movement("PURCHASE", 3, 3, 8, base);
    await movement("PURCHASE", 2, 5, 10, new Date(base.getTime() + 1000));
    await movement("CONSUMPTION", -1, 4, null, new Date(base.getTime() + 2000));

    const migrationSql = readFileSync(
      "prisma/migrations/20261130180000_fx1_cost_margin/migration.sql",
      "utf8"
    );
    const backfillSql = migrationSql
      .slice(migrationSql.indexOf("WITH RECURSIVE"))
      .trim()
      .replace(TRAILING_SEMICOLON_RE, "");
    expect(backfillSql).toContain("WITH RECURSIVE");
    await db().$executeRawUnsafe(backfillSql);

    const reloaded = await db().partsCatalog.findUniqueOrThrow({
      where: { id: part.id },
    });
    expect(decimal(reloaded.costPrice)).toBeCloseTo(8.8, 2);
  });
});
