// FX-QW — T6 (bloqueio financeiro pós-fatura) e T7 (definições à prova de engano).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { add as addPart, remove as removePart } from "../job-parts.service.js";
import { add as addRepair } from "../job-repairs.service.js";
import { add as addPayment } from "../payment.service.js";

vi.mock("../../lib/crypto.js", () => ({ decryptSecret: vi.fn(() => "k") }));

const INVOICED_JOB = {
  id: "j1",
  status: "IN_PROGRESS",
  invoiceDocId: "4242", // já faturada
  technicianId: null,
};

function prismaForJob(job: object | null) {
  return {
    job: { findUnique: vi.fn(async () => job) },
    jobPart: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
    },
    partsCatalog: { update: vi.fn() },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({
        $executeRaw: vi.fn(async () => 1),
      })
    ),
    $queryRaw: vi.fn(async () => []),
  } as never;
}

describe("T6 — reparação faturada bloqueia alterações financeiras", () => {
  beforeEach(() => vi.clearAllMocks());

  it("juntar serviço → JOB_INVOICED", async () => {
    const result = await addRepair(
      prismaForJob({ ...INVOICED_JOB }),
      "j1",
      { repairName: "Ecrã", price: 50, category: "HARDWARE" } as never,
      "u1"
    );
    expect(result).toMatchObject({ error: "JOB_INVOICED" });
  });

  it("juntar peça → JOB_INVOICED e stock INALTERADO (nenhuma escrita)", async () => {
    const prisma = prismaForJob({ ...INVOICED_JOB });
    const result = await addPart(
      prisma,
      "j1",
      {
        partName: "Bateria",
        quantity: 1,
        unitPrice: 20,
        category: "BATTERY",
      } as never,
      "u1"
    );
    expect(result).toMatchObject({ error: "JOB_INVOICED" });
    // a prova do stock inalterado: nenhuma transação/update foi sequer iniciada
    expect(
      (prisma as never as { $transaction: ReturnType<typeof vi.fn> })
        .$transaction
    ).not.toHaveBeenCalled();
  });

  it("retirar peça → JOB_INVOICED e stock inalterado", async () => {
    const prisma = {
      jobPart: {
        findFirst: vi.fn(async () => ({
          id: "jp1",
          partName: "Bateria",
          quantity: 1,
          partId: "p1",
          job: { ...INVOICED_JOB },
        })),
      },
      $transaction: vi.fn(),
    } as never;
    const result = await removePart(prisma, "j1", "jp1", "u1");
    expect(result).toMatchObject({ error: "JOB_INVOICED" });
    expect(
      (prisma as never as { $transaction: ReturnType<typeof vi.fn> })
        .$transaction
    ).not.toHaveBeenCalled();
  });

  it("reparação NÃO faturada continua a aceitar serviços (regressão)", async () => {
    const prisma = {
      job: {
        findUnique: vi.fn(async () => ({
          ...INVOICED_JOB,
          invoiceDocId: null,
        })),
      },
      jobRepair: { findFirst: vi.fn(async () => null) },
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn({
          $executeRaw: vi.fn(async () => 1),
          jobRepair: { create: vi.fn(async () => ({ id: "jr1" })) },
          auditLog: { create: vi.fn() },
        })
      ),
    } as never;
    const result = await addRepair(
      prisma,
      "j1",
      { repairName: "Ecrã", price: 50, category: "HARDWARE" } as never,
      "u1"
    );
    expect(result).not.toMatchObject({ error: "JOB_INVOICED" });
  });

  it("FS de 25 € por pagar em reparação faturada → pagamento de 25 € ACEITE", async () => {
    const prisma = {
      job: {
        findUnique: vi.fn(async () => ({
          ...INVOICED_JOB,
          depositAmount: null,
          paymentOnDeliveryMethod: null,
          payments: [],
          repairs: [{ price: { toNumber: () => 25 } }],
          partsUsed: [],
        })),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn({
          $executeRaw: vi.fn(async () => 1),
          $queryRaw: vi.fn(async () => []),
          job: {
            findUnique: vi.fn(async () => ({
              depositAmount: null,
              payments: [],
              partsUsed: [],
              repairs: [{ price: { toNumber: () => 25 } }],
            })),
          },
          payment: { create: vi.fn(async () => ({ id: "pay1" })) },
          auditLog: { create: vi.fn() },
        })
      ),
    } as never;
    const result = await addPayment(
      prisma,
      "j1",
      { amount: 25, method: "CASH" } as never,
      "u1"
    );
    expect(result).not.toMatchObject({ error: "JOB_INVOICED" });
    expect(result).not.toMatchObject({ error: "PAYMENT_EXCEEDS_BALANCE" });
  });

  it("pagamento de 30 € (acima dos 25 € em falta) → RECUSADO mesmo sem fatura", async () => {
    const prisma = {
      job: {
        findUnique: vi.fn(async () => ({
          ...INVOICED_JOB,
          depositAmount: null,
          paymentOnDeliveryMethod: null,
          payments: [],
          repairs: [{ price: { toNumber: () => 25 } }],
          partsUsed: [],
        })),
      },
    } as never;
    const result = await addPayment(
      prisma,
      "j1",
      { amount: 30, method: "CASH" } as never,
      "u1"
    );
    expect(result).toMatchObject({ error: "PAYMENT_EXCEEDS_BALANCE" });
  });

  it("retirar pagamento de reparação faturada → JOB_INVOICED", async () => {
    const { remove: removePayment } = await import("../payment.service.js");
    const prisma = {
      payment: {
        findUnique: vi.fn(async () => ({
          id: "pay1",
          amount: 25,
          method: "CASH",
          job: { id: "j1", invoiceDocId: "4242", status: "IN_PROGRESS" },
        })),
      },
      $transaction: vi.fn(),
    } as never;
    const result = await removePayment(prisma, "j1", "pay1", "u1");
    expect(result).toMatchObject({ error: "JOB_INVOICED" });
  });

  it("marcar pagamento na entrega (PD) em reparação faturada → JOB_INVOICED", async () => {
    const { setPaymentOnDelivery } = await import("../payment.service.js");
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => {
        const tx = {
          $queryRaw: vi.fn(async () => []),
          job: {
            findUnique: vi.fn(async () => ({
              ...INVOICED_JOB,
              depositAmount: null,
              paymentOnDeliveryMethod: null,
              payments: [],
              repairs: [{ price: { toNumber: () => 25 } }],
              partsUsed: [],
            })),
          },
        };
        return await fn(tx);
      }),
      job: {
        findUnique: vi.fn(async () => ({
          ...INVOICED_JOB,
          depositAmount: null,
          paymentOnDeliveryMethod: null,
          payments: [],
          repairs: [{ price: { toNumber: () => 25 } }],
          partsUsed: [],
        })),
      },
    } as never;
    const result = await setPaymentOnDelivery(
      prisma,
      "j1",
      "CASH" as never,
      "u1"
    );
    expect(result).toMatchObject({ error: "JOB_INVOICED" });
  });
});

describe("emissão em curso bloqueia mutações (revisão — race das linhas)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("juntar serviço com marca por resolver e provider inconfirmável → INVOICE_CONFIRMING", async () => {
    // Sem configuração do provider no mock, a marca não pode ser confirmada
    // nem limpa — a mutação é recusada com «tente daqui a pouco» e o
    // bloqueio mantém-se (nunca se assume que o documento não existe).
    await expect(
      addRepair(
        prismaForJob({
          id: "j-qw-lock",
          status: "IN_PROGRESS",
          invoiceDocId: null,
          invoiceIssuingAt: new Date(),
          technicianId: null,
        }),
        "j1",
        { repairName: "Ecrã", price: 50, category: "HARDWARE" } as never,
        "u1"
      )
    ).rejects.toMatchObject({ code: "INVOICE_CONFIRMING" });
  });

  it("marca encalhada por crash, provider sem documento → marca limpa e mutação aceite", async () => {
    // Provider responde: NÃO há documento nenhum com este uid — a emissão
    // morreu antes do create, por isso a marca é limpa e a mutação segue.
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL) => {
        const href = String(url);
        const body = href.endsWith("/shops/invoicing-connection")
          ? {
              account: "loja",
              accountKey: "loja",
              capabilities: { customers: true, sendEmail: true },
              provider: "invoicexpress",
              status: "connected",
            }
          : { documents: [] };
        return Promise.resolve({
          json: async () => body,
          ok: true,
          status: 200,
        } as Response);
      })
    );
    const staleIssuingAt = new Date(Date.now() - 6 * 60 * 1000);
    const prisma = {
      job: {
        findUnique: vi.fn(async () => ({
          id: "j-qw-lock",
          jobCode: "JOB-QW-LOCK",
          status: "IN_PROGRESS",
          invoiceDocId: null,
          invoiceIssuingAt: staleIssuingAt,
          technicianId: null,
        })),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      jobPart: { findMany: vi.fn(async () => []) },
      shopSettings: {
        findUnique: vi.fn(async () => ({
          cloudEntitlements: ["invoicing"],
          cloudSyncedAt: new Date(),
          cloudApiUrl: "https://cloud.example.test",
          cloudShopTokenEncrypted: "enc-cloud-token",
          invoicingEnabled: true,
          invoicingTaxName: "IVA23",
        })),
      },
      jobRepair: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn({
          $executeRaw: vi.fn(async () => 1),
          jobRepair: { create: vi.fn(async () => ({ id: "jr1" })) },
          auditLog: { create: vi.fn() },
        })
      ),
    } as never;
    const result = await addRepair(
      prisma,
      "j1",
      { repairName: "Ecrã", price: 50, category: "HARDWARE" } as never,
      "u1"
    );
    expect(result).not.toMatchObject({ error: "JOB_INVOICED" });
  });
});

describe("T7 — definições do InvoiceXpress à prova de engano", () => {
  it("conta com URL completo colado → normalizada para o subdomínio", async () => {
    const { updateInvoicingSettingsSchema } = await import(
      "../../../shared/schemas/settings.schema.js"
    );
    for (const pasted of [
      "https://loja123.app.invoicexpress.com/invoices",
      "https://loja123.web.invoicexpress.com/",
      "loja123.app.invoicexpress.com",
    ]) {
      const parsed = updateInvoicingSettingsSchema.safeParse({
        account: pasted,
      });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.account).toBe("loja123");
      }
    }
  });

  it("nome e identificador externo do imposto só podem mudar em conjunto", async () => {
    const { updateInvoicingSettingsSchema } = await import(
      "../../../shared/schemas/settings.schema.js"
    );
    expect(
      updateInvoicingSettingsSchema.safeParse({ taxName: "IVA Normal" }).success
    ).toBe(false);
    expect(
      updateInvoicingSettingsSchema.safeParse({ taxExternalId: "101" }).success
    ).toBe(false);
    expect(
      updateInvoicingSettingsSchema.safeParse({
        taxExternalId: "101",
        taxName: "IVA Normal",
      }).success
    ).toBe(true);
  });

  it("chave com formato impossível (url/espaços/barras) → recusada", async () => {
    const { updateInvoicingSettingsSchema } = await import(
      "../../../shared/schemas/settings.schema.js"
    );
    for (const bad of ["https://x.app.invoicexpress.com", "ab cd", "a/b"]) {
      expect(
        updateInvoicingSettingsSchema.safeParse({ apiKey: bad }).success
      ).toBe(false);
    }
    expect(
      updateInvoicingSettingsSchema.safeParse({ apiKey: "abc123DEF-xyz" })
        .success
    ).toBe(true);
  });
});
