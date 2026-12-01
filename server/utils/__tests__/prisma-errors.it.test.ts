/**
 * Integration test: Prisma 7 + adapter-pg reports unique violations in
 * driverAdapterError metadata, not in the legacy meta.target shape. This must
 * run against real PostgreSQL — a mocked error was exactly what hid the bug.
 */
import { spawn } from "node:child_process";
import { PrismaClient } from "@generated/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { retryGeneratedCodeCollision } from "../item-code.js";

const DB_NAME = `p2002_it_${process.pid}_${Math.random()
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
      "[p2002-it] no PostgreSQL reachable — tests will skip:",
      (error as Error).message
    );
  } finally {
    await probe.end().catch(() => undefined);
  }
}

let adminClient: Client | null = null;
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

  prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: testDbUrl }),
  });
}, 120_000);

afterAll(async () => {
  if (prisma) {
    await prisma.$disconnect().catch(() => undefined);
  }
  if (adminClient) {
    await adminClient
      .query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`)
      .catch(() => undefined);
    await adminClient.end().catch(() => undefined);
  }
});

describe.skipIf(!serverReachable)(
  "Prisma unique violations (integration)",
  () => {
    it("retries a generated-code collision reported by the real pg adapter", async () => {
      const db = prisma;
      if (!db) {
        throw new Error("integration prisma client missing");
      }
      const data = {
        category: "OTHER" as const,
        code: "P-999999999",
        defaultPrice: 1,
        name: "Artigo de teste",
      };
      await db.partsCatalog.create({ data });
      let attempts = 0;

      const result = await retryGeneratedCodeCollision(async () => {
        attempts += 1;
        if (attempts === 1) {
          await db.partsCatalog.create({ data });
        }
        return "retried";
      });

      expect(result).toBe("retried");
      expect(attempts).toBe(2);
    });
  }
);
