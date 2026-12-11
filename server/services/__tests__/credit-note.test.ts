// Notas de crédito — efeitos locais atómicos (stock + caixa) e o estado
// fiscal refletido da Cloud. O provider é simulado: nenhum teste fala com
// um serviço de faturação real.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  provider: {
    createCreditNote: vi.fn(),
    getDocument: vi.fn(),
    listCreditNotes: vi.fn(),
  },
}));

vi.mock("../invoicing.service.js", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    loadCreditNoteProviderConfig: vi.fn(async () => ({
      provider: mocks.provider,
    })),
  };
});

import { AppError } from "@shared/errors/app-error.js";
import {
  createCreditNoteForJob,
  createCreditNoteForSale,
} from "../credit-note.service.js";

const log = {
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as never;

const SETTINGS = {
  cloudEntitlements: ["invoicing"],
  cloudSyncedAt: new Date(),
};

function documentRows() {
  return {
    externalId: "doc-1",
    kind: "FR",
    lines: [
      {
        description: "Reparação ecrã",
        quantity: 1,
        taxRateValue: 23,
        unitPriceNet: 100,
      },
      { description: "Capa", quantity: 3, taxRateValue: 23, unitPriceNet: 10 },
    ],
    netTotal: 130,
    number: "FR 1",
    taxTotal: 29.9,
  };
}

function saleEntity() {
  return {
    id: "s1",
    invoiceDocId: "doc-1",
    invoiceDocType: "FR",
    invoiceNumber: "FR 1",
    saleCode: "VND-1",
    items: [
      { name: "Reparação ecrã", partId: null, quantity: 1, unitPrice: 123 },
      { name: "Capa", partId: "part-capa", quantity: 3, unitPrice: 12.3 },
    ],
    payments: [{ amount: 159.9, method: "CASH" }],
  };
}

function fakePrisma(overrides: Record<string, unknown> = {}) {
  const state = {
    creditNotes: [] as Record<string, unknown>[],
    movements: [] as Record<string, unknown>[],
    salePayments: [] as Record<string, unknown>[],
    payments: [] as Record<string, unknown>[],
    stock: new Map([["part-capa", 5]]),
  };
  const tx = {
    partsCatalog: {
      update: vi.fn(
        ({
          data,
          where,
        }: {
          data: { stockQuantity: { increment: number } };
          where: { id: string };
        }) => {
          const next =
            (state.stock.get(where.id) ?? 0) + data.stockQuantity.increment;
          state.stock.set(where.id, next);
          return Promise.resolve({ stockQuantity: next });
        }
      ),
    },
    stockMovement: {
      create: vi.fn(({ data }: { data: Record<string, unknown> }) => {
        state.movements.push(data);
        return Promise.resolve(data);
      }),
    },
    salePayment: {
      create: vi.fn(({ data }: { data: Record<string, unknown> }) => {
        state.salePayments.push(data);
        return Promise.resolve(data);
      }),
    },
    payment: {
      create: vi.fn(({ data }: { data: Record<string, unknown> }) => {
        state.payments.push(data);
        return Promise.resolve(data);
      }),
    },
    creditNote: {
      create: vi.fn(({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `cn-${state.creditNotes.length + 1}`, ...data };
        state.creditNotes.push(row);
        return Promise.resolve(row);
      }),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(tx)
    ),
    creditNote: {
      count: vi.fn(async () => state.creditNotes.length),
      findUnique: vi.fn(async () => null),
    },
    sale: {
      findUnique: vi.fn(async () => saleEntity()),
    },
    job: {
      findUnique: vi.fn(async () => null),
    },
    shopSettings: {
      findUnique: vi.fn(async () => ({ ...SETTINGS })),
      create: vi.fn(async () => ({ ...SETTINGS })),
    },
    listedProduct: { findFirst: vi.fn(async () => null) },
    ...overrides,
  };
  return { prisma: prisma as never, state };
}

function installProvider() {
  mocks.provider.getDocument.mockImplementation(async () => documentRows());
  mocks.provider.listCreditNotes.mockImplementation(async () => ({
    creditNotes: [],
    creditedByLine: [],
  }));
  mocks.provider.createCreditNote.mockImplementation(async () => ({
    document: { externalId: "nc-9", number: "NC 9", state: "finalized" },
    issuanceId: "iss-9",
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  installProvider();
});

describe("credit-note.service — venda", () => {
  const input = {
    lines: [{ lineIndex: 1, quantity: 2 }],
    reason: "Artigo com defeito",
    returnStock: true,
  };

  it("caminho feliz: stock devolvido, reembolso negativo e nota emitida", async () => {
    const { prisma, state } = fakePrisma();
    const { note } = await createCreditNoteForSale(
      prisma,
      "s1",
      input,
      "u1",
      log
    );

    expect(note.status).toBe("issued");
    expect(note.creditDocNumber).toBe("NC 9");
    expect(note.reference).toBe("VND-1-NC1");
    // 2 capas de volta ao stock com movimento RETURN e saldo do UPDATE.
    expect(state.stock.get("part-capa")).toBe(7);
    expect(state.movements).toHaveLength(1);
    expect(state.movements[0]).toMatchObject({
      type: "RETURN",
      quantity: 2,
      balanceAfter: 7,
      reference: "VND-1-NC1",
    });
    // Reembolso = pagamento negativo no método predominante (CASH).
    expect(state.salePayments).toHaveLength(1);
    expect(state.salePayments[0].amount).toBeLessThan(0);
    expect(state.salePayments[0]).toMatchObject({ method: "CASH" });
    // 2 × 12,30 = 24,60 → 2460 cêntimos (linha 3 × 10 net + 23%).
    expect(state.salePayments[0].amount).toBeCloseTo(-24.6, 2);
    expect(state.creditNotes[0]).toMatchObject({
      creditTotalCents: 2460,
      refundMethod: "CASH",
      returnStock: true,
    });
  });

  it("sem módulo Pro falha antes de qualquer efeito ou chamada à Cloud", async () => {
    const { prisma, state } = fakePrisma({
      shopSettings: {
        findUnique: vi.fn(async () => ({ ...SETTINGS, cloudEntitlements: [] })),
        create: vi.fn(async () => ({ ...SETTINGS })),
      },
    });
    await expect(
      createCreditNoteForSale(prisma, "s1", input, "u1", log)
    ).rejects.toMatchObject({ code: "CLOUD_MODULE_REQUIRED" });
    expect(mocks.provider.createCreditNote).not.toHaveBeenCalled();
    expect(state.creditNotes).toHaveLength(0);
    expect(state.movements).toHaveLength(0);
  });

  it("venda por faturar é recusada", async () => {
    const { prisma } = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          ...saleEntity(),
          invoiceDocId: null,
        })),
      },
    });
    await expect(
      createCreditNoteForSale(prisma, "s1", input, "u1", log)
    ).rejects.toThrow(AppError);
    expect(mocks.provider.createCreditNote).not.toHaveBeenCalled();
  });

  it("quantidade acima do disponível falha antes da escrita fiscal", async () => {
    const { prisma, state } = fakePrisma();
    await expect(
      createCreditNoteForSale(
        prisma,
        "s1",
        { ...input, lines: [{ lineIndex: 1, quantity: 4 }] },
        "u1",
        log
      )
    ).rejects.toThrow(AppError);
    expect(mocks.provider.createCreditNote).not.toHaveBeenCalled();
    expect(state.creditNotes).toHaveLength(0);
  });

  it("escrita incerta regista os efeitos uma vez e fica a reconciliar", async () => {
    const { ProviderError } = await import("../invoicing/provider.js");
    mocks.provider.createCreditNote.mockImplementation(() => {
      throw new ProviderError({ ambiguous: true, kind: "ambiguous" });
    });
    const { prisma, state } = fakePrisma();
    const { note } = await createCreditNoteForSale(
      prisma,
      "s1",
      input,
      "u1",
      log
    );
    expect(note.status).toBe("issuing");
    expect(note.creditDocId).toBeNull();
    // Mesmo incerta, a devolução física aconteceu — stock e caixa registados.
    expect(state.stock.get("part-capa")).toBe(7);
    expect(state.salePayments).toHaveLength(1);
  });

  it("falha definitiva da Cloud não regista nada e propaga o erro", async () => {
    const { ProviderError } = await import("../invoicing/provider.js");
    mocks.provider.createCreditNote.mockImplementation(() => {
      throw new ProviderError({ kind: "provider" });
    });
    const { prisma, state } = fakePrisma();
    await expect(
      createCreditNoteForSale(prisma, "s1", input, "u1", log)
    ).rejects.toThrow();
    expect(state.creditNotes).toHaveLength(0);
    expect(state.movements).toHaveLength(0);
    expect(state.salePayments).toHaveLength(0);
  });

  it("sem devolução de stock não toca no catálogo mas reembolsa", async () => {
    const { prisma, state } = fakePrisma();
    await createCreditNoteForSale(
      prisma,
      "s1",
      { ...input, returnStock: false },
      "u1",
      log
    );
    expect(state.stock.get("part-capa")).toBe(5);
    expect(state.movements).toHaveLength(0);
    expect(state.salePayments).toHaveLength(1);
  });
});

describe("credit-note.service — reparação", () => {
  it("reembolso entra como Payment negativo da reparação", async () => {
    const { prisma, state } = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j1",
          invoiceDocId: "doc-1",
          invoiceDocType: "FR",
          jobCode: "REP-7",
          payments: [{ amount: 159.9, method: "MBWAY" }],
        })),
      },
      jobRepair: { findMany: vi.fn(async () => [{ id: "r1", quantity: 1 }]) },
      jobPart: {
        findMany: vi.fn(async () => [{ partId: "part-capa", quantity: 3 }]),
      },
    });
    // Documento com a ordem de emissão do job: repairs primeiro, parts depois.
    mocks.provider.getDocument.mockImplementation(async () => documentRows());
    const { note } = await createCreditNoteForJob(
      prisma,
      "j1",
      {
        lines: [{ lineIndex: 1, quantity: 2 }],
        reason: "Peça com defeito",
        returnStock: true,
      },
      "u1",
      log
    );
    expect(note.reference).toBe("REP-7-NC1");
    expect(state.payments).toHaveLength(1);
    expect(state.payments[0]).toMatchObject({ method: "MBWAY", jobId: "j1" });
    expect(state.payments[0].amount).toBeCloseTo(-24.6, 2);
  });
});
