/**
 * CP0 integration tests against temporary PostgreSQL: stock weighted cost,
 * shipping outside the cost basis, duplicates, credit notes and supplier
 * reference memory. Skips cleanly when no PostgreSQL is reachable.
 */
import { spawn } from "node:child_process";
import { PrismaClient } from "@generated/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordPurchase } from "../services/stock-movement.service.js";
import {
  confirmSupplierInvoice,
  supplierReferenceSuggestion,
} from "../services/supplier-invoice.service.js";

const GENERATED_PART_CODE_RE = /^P-\d{9}$/;
const DB_NAME = `cp0_it_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const baseUrl = process.env.DATABASE_URL as string;
const match = (baseUrl ?? "").match(
  /^(postgresql:\/\/(?:[^/@:]+(?::[^/]*)?@)?[^/]+)\/([^?]+)(.*)$/
);
const adminUrl = match ? `${match[1]}/postgres${match[3] ?? ""}` : null;
const testDbUrl = match ? `${match[1]}/${DB_NAME}${match[3] ?? ""}` : null;

let serverReachable = false;
if (match && adminUrl) {
  const probe = new Client({
    connectionString: adminUrl,
    connectionTimeoutMillis: 3000,
  });
  try {
    await probe.connect();
    serverReachable = true;
  } catch {
    // Sem PostgreSQL local a suite unitária continua; a integração corre no CI/dev com DB.
  } finally {
    await probe.end().catch(() => undefined);
  }
}

let adminClient: Client | null = null;
let prisma: PrismaClient | null = null;

const db = (): PrismaClient => {
  if (!prisma) {
    throw new Error("integration prisma client missing");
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
  const child = spawn("bunx", ["prisma", "migrate", "deploy"], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: testDbUrl },
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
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
  await prisma.shopSettings.create({
    data: {
      cloudEntitlements: ["invoicing"],
      cloudSyncedAt: new Date(),
      id: "default",
      shopTaxId: "509999999",
    },
  });
}, 120_000);

afterAll(async () => {
  await prisma?.$disconnect().catch(() => undefined);
  if (adminClient) {
    await adminClient
      .query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`)
      .catch(() => undefined);
    await adminClient.end().catch(() => undefined);
  }
});

async function user(tag: string) {
  return await db().user.create({
    data: {
      email: `cp0-${tag}@test.local`,
      name: tag,
      role: "OWNER",
      username: `cp0-${tag}-${Math.random().toString(36).slice(2, 7)}`,
    },
  });
}

async function part(tag: string, stockQuantity = 0) {
  return await db().partsCatalog.create({
    data: {
      code: `P-TEST-${tag}-${Math.random().toString(36).slice(2, 8)}`.toUpperCase(),
      category: "SCREEN",
      defaultPrice: 100,
      name: `Part-${tag}`,
      stockQuantity,
    },
  });
}

function input(overrides: Record<string, unknown> = {}) {
  const totalNet = 20;
  const totalTax = 4.6;
  return {
    attachment: null,
    atcud: "ABC123-1",
    buyerTaxId: "509999999",
    documentDate: "2026-11-30",
    documentNumber: `FT TEST/${Math.random().toString(36).slice(2, 9)}`,
    documentStatus: "N",
    documentType: "FT",
    lines: [],
    notSubjectAmount: 0,
    rawQr: null,
    stampTax: 0,
    supplierId: null,
    supplierName: "Fornecedor CP0",
    supplierTaxId: "501234567",
    totalDocument: 24.6,
    vatRateTotals: [{ base: totalNet, rate: 23, region: "PT", tax: totalTax }],
    withholdingTax: null,
    ...overrides,
  } as Parameters<typeof confirmSupplierInvoice>[1];
}

function stockLine(partId: string, unitCost = 10, quantity = 2) {
  return {
    discountPercent: 0,
    isShipping: false,
    partId,
    quantity,
    supplierReference: "REF-1",
    unitCost,
    vatRate: 23,
  };
}

describe.skipIf(!serverReachable)(
  "CP0 supplier invoice import (integration)",
  () => {
    it("entrada de 2 peças a 10 € com 3 em stock a 8 € atualiza o custo médio para 8,80 €", async () => {
      const u = await user("weighted");
      const p = await part("weighted");
      await recordPurchase(db(), p.id, { quantity: 3, unitCost: 8 }, u.id);

      const invoice = await confirmSupplierInvoice(
        db(),
        input({ lines: [stockLine(p.id, 10, 2)] }),
        u.id
      );
      expect(Number(invoice.totalNet)).toBe(20);
      expect(Number(invoice.totalTax)).toBe(4.6);
      expect(Number(invoice.totalGross)).toBe(24.6);

      const reloaded = await db().partsCatalog.findUniqueOrThrow({
        where: { id: p.id },
      });
      expect(Number(reloaded.costPrice)).toBeCloseTo(8.8, 2);
      expect(reloaded.stockQuantity).toBe(5);
      const movement = await db().stockMovement.findFirstOrThrow({
        orderBy: { createdAt: "desc" },
        where: { partId: p.id },
      });
      expect(Number(movement.unitCost)).toBe(10);
    });

    it("usa o valor líquido com desconto no custo médio sem perder cêntimos de arredondamento", async () => {
      const u = await user("discount-average");
      const p = await part("discount-average");
      await recordPurchase(db(), p.id, { quantity: 50, unitCost: 0.01 }, u.id);

      await confirmSupplierInvoice(
        db(),
        input({
          lines: [
            {
              ...stockLine(p.id, 0.01, 100),
              discountPercent: 60,
            },
          ],
          totalDocument: 0.49,
          vatRateTotals: [{ base: 0.4, rate: 23, region: "PT", tax: 0.09 }],
        }),
        u.id
      );

      const reloaded = await db().partsCatalog.findUniqueOrThrow({
        where: { id: p.id },
      });
      expect(Number(reloaded.costPrice)).toBe(0.01);
      expect(reloaded.stockQuantity).toBe(150);
    });

    it("aceita total de imposto com diferença de exatamente um cêntimo", async () => {
      const u = await user("tax-tolerance");
      const p = await part("tax-tolerance");
      const invoice = await confirmSupplierInvoice(
        db(),
        input({ lines: [stockLine(p.id)], totalTax: 4.61 }),
        u.id
      );
      expect(Number(invoice.totalTax)).toBe(4.6);
    });

    it("rejeita um total de imposto incoerente com as taxas e o imposto de selo", async () => {
      const u = await user("tax-mismatch");
      const p = await part("tax-mismatch");
      await expect(
        confirmSupplierInvoice(
          db(),
          input({ lines: [stockLine(p.id)], totalTax: 0 }),
          u.id
        )
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect(
        (await db().partsCatalog.findUniqueOrThrow({ where: { id: p.id } }))
          .stockQuantity
      ).toBe(0);
    });

    it("portes conferem no total mas ficam fora do custo médio e sem movimento de stock", async () => {
      const u = await user("shipping");
      const p = await part("shipping");
      const invoice = await confirmSupplierInvoice(
        db(),
        input({
          lines: [
            stockLine(p.id, 10, 1),
            {
              discountPercent: 0,
              isShipping: true,
              quantity: 1,
              unitCost: 5,
              vatRate: 23,
            },
          ],
          totalDocument: 18.45,
          vatRateTotals: [{ base: 15, rate: 23, region: "PT", tax: 3.45 }],
        }),
        u.id
      );

      const reloaded = await db().partsCatalog.findUniqueOrThrow({
        where: { id: p.id },
      });
      expect(Number(reloaded.costPrice)).toBe(10);
      expect(invoice.lines).toHaveLength(2);
      expect(Number(invoice.shippingNet)).toBe(5);
      expect(
        invoice.lines.filter((line) => line.isShipping)[0]?.stockMovementId
      ).toBeNull();
    });

    it("o mesmo NIF do fornecedor + número de documento fica bloqueado como duplicado", async () => {
      const u = await user("duplicate");
      const p = await part("duplicate");
      const first = input({
        documentNumber: "FT DUP/1",
        lines: [stockLine(p.id)],
      });
      await confirmSupplierInvoice(db(), first, u.id);

      await expect(
        confirmSupplierInvoice(
          db(),
          input({ ...first, lines: [stockLine(p.id)] }),
          u.id
        )
      ).rejects.toMatchObject({ code: "SUPPLIER_INVOICE_DUPLICATE" });
    });

    it("soma diferente do QR não confirma nem mexe no stock", async () => {
      const u = await user("mismatch");
      const p = await part("mismatch");
      await expect(
        confirmSupplierInvoice(
          db(),
          input({ lines: [stockLine(p.id, 9, 2)] }),
          u.id
        )
      ).rejects.toMatchObject({ code: "SUPPLIER_INVOICE_TOTAL_MISMATCH" });
      expect(
        (await db().partsCatalog.findUniqueOrThrow({ where: { id: p.id } }))
          .stockQuantity
      ).toBe(0);
    });

    it("nota de crédito do fornecedor gera saída assinada com o custo médio original", async () => {
      const u = await user("credit");
      const p = await part("credit");
      await recordPurchase(db(), p.id, { quantity: 3, unitCost: 8 }, u.id);
      await confirmSupplierInvoice(
        db(),
        input({
          documentType: "NC",
          lines: [stockLine(p.id, 8, 1)],
          totalDocument: 9.84,
          vatRateTotals: [{ base: 8, rate: 23, region: "PT", tax: 1.84 }],
        }),
        u.id
      );

      const reloaded = await db().partsCatalog.findUniqueOrThrow({
        where: { id: p.id },
      });
      const movement = await db().stockMovement.findFirstOrThrow({
        orderBy: { createdAt: "desc" },
        where: { partId: p.id },
      });
      expect(reloaded.stockQuantity).toBe(2);
      expect(movement.quantity).toBe(-1);
      expect(Number(movement.unitCost)).toBe(8);
    });

    it("cria peça nova de catálogo com código fiscal gerado", async () => {
      const u = await user("newpart");
      const invoice = await confirmSupplierInvoice(
        db(),
        input({
          lines: [
            {
              ...stockLine("", 10, 2),
              category: "SCREEN",
              defaultPrice: 39.99,
              newPartName: "Peça criada CP0",
              partId: undefined,
            },
          ],
        }),
        u.id
      );
      const line = invoice.lines[0];
      const created = await db().partsCatalog.findUniqueOrThrow({
        where: { id: line.partId ?? "" },
      });
      expect(created.name).toBe("Peça criada CP0");
      expect(created.code).toMatch(GENERATED_PART_CODE_RE);
      expect(created.stockQuantity).toBe(2);
    });

    it("memoriza fornecedor+referência→peça para sugerir a peça na importação seguinte", async () => {
      const u = await user("memory");
      const p = await part("memory");
      await confirmSupplierInvoice(
        db(),
        input({
          lines: [{ ...stockLine(p.id), supplierReference: "abc 123" }],
        }),
        u.id
      );

      const suggestion = await supplierReferenceSuggestion(db(), {
        reference: "ABC 123",
        supplierTaxId: "501234567",
      });
      expect(suggestion?.partId).toBe(p.id);
    });
  }
);
