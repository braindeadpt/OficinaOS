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
    acquireInvoicingWriteAuthorization: vi.fn(async () => vi.fn()),
    loadCreditNoteProviderConfig: vi.fn(async () => ({
      provider: mocks.provider,
    })),
    withInvoicingWriteGuard: vi.fn(
      async (
        acquire: () => Promise<() => void>,
        write: () => Promise<unknown>
      ) => {
        const release = await acquire();
        try {
          return await write();
        } finally {
          release();
        }
      }
    ),
  };
});

import { AppError } from "@shared/errors/app-error.js";
import { createCreditNoteSchema } from "../../../shared/schemas/credit-note.schema.js";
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
      findFirst: vi.fn(
        async ({ where }: { where: { status?: string } } = { where: {} }) =>
          state.creditNotes.find(
            (note) => !where.status || note.status === where.status
          ) ?? null
      ),
      findMany: vi.fn(
        async (
          { where }: { where?: Record<string, unknown> } = { where: {} }
        ) =>
          state.creditNotes.filter((note) =>
            Object.entries(where ?? {}).every(
              ([key, value]) => value === undefined || note[key] === value
            )
          )
      ),
      findUnique: vi.fn(async () => null),
      update: vi.fn(
        ({
          data,
          where,
        }: {
          data: Record<string, unknown>;
          where: { id: string };
        }) => {
          const row = state.creditNotes.find((note) => note.id === where.id);
          if (row) {
            Object.assign(row, data);
          }
          return Promise.resolve(row);
        }
      ),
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

function installTwoUnitSaleScenario() {
  const document = documentRows();
  const sale = saleEntity();
  mocks.provider.getDocument.mockImplementation(async () => ({
    ...document,
    lines: [
      document.lines[0],
      { ...document.lines[1], quantity: 2, unitPriceNet: 10 },
    ],
    netTotal: 120,
    taxTotal: 27.6,
  }));
  return {
    sale: {
      findUnique: vi.fn(async () => ({
        ...sale,
        items: [
          sale.items[0],
          { ...sale.items[1], quantity: 2, unitPrice: 12.3 },
        ],
        payments: [{ amount: 147.6, method: "CASH" }],
      })),
    },
  };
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

describe("credit-note.service — regra de fecho da revisão", () => {
  const input = {
    lines: [{ lineIndex: 1, quantity: 2 }],
    reason: "Artigo com defeito",
    returnStock: true,
  };
  const singleUnitInput = {
    ...input,
    lines: [{ lineIndex: 1, quantity: 1 }],
  };

  it("a escrita fiscal corre dentro da guarda de configuração", async () => {
    const { acquireInvoicingWriteAuthorization } = await import(
      "../invoicing.service.js"
    );
    vi.mocked(acquireInvoicingWriteAuthorization).mockRejectedValueOnce(
      new AppError("INVOICING_NOT_CONFIGURED")
    );
    const { prisma, state } = fakePrisma();
    await expect(
      createCreditNoteForSale(prisma, "s1", input, "u1", log)
    ).rejects.toMatchObject({ code: "INVOICING_NOT_CONFIGURED" });
    // A desativação concorrente impediu o POST — e nada se regista localmente.
    expect(mocks.provider.createCreditNote).not.toHaveBeenCalled();
    expect(state.creditNotes).toHaveLength(0);
    expect(state.movements).toHaveLength(0);
    expect(state.salePayments).toHaveLength(0);
  });

  it("nota de todas as linhas totaliza exatamente o documento (resto de 1 cêntimo)", async () => {
    // 3 linhas de 2,71€ + IVA 23%: brutos de 333,33… cêntimos cada — o
    // arredondamento independente por linha ficava 1 cêntimo aquém do total.
    mocks.provider.getDocument.mockImplementation(async () => ({
      externalId: "doc-1",
      kind: "FR",
      lines: [
        { description: "A", quantity: 1, taxRateValue: 23, unitPriceNet: 2.71 },
        { description: "B", quantity: 1, taxRateValue: 23, unitPriceNet: 2.71 },
        { description: "C", quantity: 1, taxRateValue: 23, unitPriceNet: 2.71 },
      ],
      netTotal: 8.13,
      number: "FR 1",
      taxTotal: 1.87,
    }));
    const { prisma, state } = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          ...saleEntity(),
          items: [
            { name: "A", partId: null, quantity: 1, unitPrice: 3.33 },
            { name: "B", partId: null, quantity: 1, unitPrice: 3.33 },
            { name: "C", partId: null, quantity: 1, unitPrice: 3.33 },
          ],
        })),
      },
    });
    const { note } = await createCreditNoteForSale(
      prisma,
      "s1",
      {
        lines: [
          { lineIndex: 0, quantity: 1 },
          { lineIndex: 1, quantity: 1 },
          { lineIndex: 2, quantity: 1 },
        ],
        reason: "Devolução total",
        returnStock: false,
      },
      "u1",
      log
    );
    // 10,00€ exatos — nem 9,99€ nem 10,01€.
    expect(note.creditTotalCents).toBe(1000);
    const linesJson = note.lines as { amountCents: number }[];
    expect(linesJson.reduce((sum, line) => sum + line.amountCents, 0)).toBe(
      1000
    );
    expect(state.salePayments[0].amount).toBeCloseTo(-10, 2);
  });

  it("repetição após resultado incerto usa a mesma referência e não duplica efeitos", async () => {
    const { ProviderError } = await import("../invoicing/provider.js");
    mocks.provider.createCreditNote
      .mockImplementationOnce(() => {
        throw new ProviderError({ ambiguous: true, kind: "ambiguous" });
      })
      .mockImplementationOnce(async () => ({
        document: { externalId: "nc-1", number: "NC 9" },
      }));
    const { prisma, state } = fakePrisma();

    const first = await createCreditNoteForSale(prisma, "s1", input, "u1", log);
    expect(first.note.status).toBe("issuing");
    expect(state.creditNotes).toHaveLength(1);
    expect(state.salePayments).toHaveLength(1);
    expect(state.stock.get("part-capa")).toBe(7);

    const second = await createCreditNoteForSale(
      prisma,
      "s1",
      input,
      "u1",
      log
    );
    expect(second.note.status).toBe("issued");
    // A mesma identidade: as duas chamadas levaram a referência VND-1-NC1.
    const references = mocks.provider.createCreditNote.mock.calls.map(
      (call) =>
        (call as unknown as [string, string, { reference: string }])[2]
          .reference
    );
    expect(references).toEqual(["VND-1-NC1", "VND-1-NC1"]);
    // Uma única nota, efeitos registados uma única vez.
    expect(state.creditNotes).toHaveLength(1);
    expect(state.salePayments).toHaveLength(1);
    expect(state.stock.get("part-capa")).toBe(7);
  });

  it("dois cliques concorrentes na mesma devolução emitem uma única nota", async () => {
    let finishPost!: () => void;
    const postGate = new Promise<{
      document: { externalId: string; number: string };
    }>((resolve) => {
      finishPost = () =>
        resolve({ document: { externalId: "nc-9", number: "NC 9" } });
    });
    mocks.provider.createCreditNote.mockImplementationOnce(() => postGate);
    const { prisma, state } = fakePrisma();

    const firstPromise = createCreditNoteForSale(
      prisma,
      "s1",
      input,
      "u1",
      log
    );
    const secondPromise = createCreditNoteForSale(
      prisma,
      "s1",
      input,
      "u1",
      log
    );
    await vi.waitFor(() =>
      expect(mocks.provider.createCreditNote).toHaveBeenCalledTimes(1)
    );
    finishPost();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(second.note.id).toBe(first.note.id);
    expect(mocks.provider.createCreditNote).toHaveBeenCalledTimes(1);
    expect(state.creditNotes).toHaveLength(1);
    expect(state.salePayments).toHaveLength(1);
    expect(state.movements).toHaveLength(1);
    expect(state.stock.get("part-capa")).toBe(7);
  });

  it("repetição com seleção diferente é recusada até reconciliar", async () => {
    const { ProviderError } = await import("../invoicing/provider.js");
    mocks.provider.createCreditNote.mockImplementationOnce(() => {
      throw new ProviderError({ ambiguous: true, kind: "ambiguous" });
    });
    const { prisma } = fakePrisma();
    await createCreditNoteForSale(prisma, "s1", input, "u1", log);
    await expect(
      createCreditNoteForSale(
        prisma,
        "s1",
        { ...input, lines: [{ lineIndex: 1, quantity: 1 }] },
        "u1",
        log
      )
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("reconciliada como emitida, a mesma repetição não emite nem repete efeitos", async () => {
    const { ProviderError } = await import("../invoicing/provider.js");
    mocks.provider.createCreditNote.mockImplementationOnce(() => {
      throw new ProviderError({ ambiguous: true, kind: "ambiguous" });
    });
    const { prisma, state } = fakePrisma(installTwoUnitSaleScenario());

    const first = await createCreditNoteForSale(
      prisma,
      "s1",
      singleUnitInput,
      "u1",
      log
    );
    expect(first.note.status).toBe("issuing");
    expect(state.stock.get("part-capa")).toBe(6);
    expect(state.salePayments).toHaveLength(1);

    // A reconciliação posterior confirmou a emissão fiscal desta operação.
    state.creditNotes[0].status = "issued";
    const second = await createCreditNoteForSale(
      prisma,
      "s1",
      singleUnitInput,
      "u1",
      log
    );

    expect(second.note.id).toBe(first.note.id);
    expect(second.note.status).toBe("issued");
    expect(mocks.provider.createCreditNote).toHaveBeenCalledTimes(1);
    expect(state.creditNotes).toHaveLength(1);
    expect(state.salePayments).toHaveLength(1);
    expect(state.movements).toHaveLength(1);
    expect(state.stock.get("part-capa")).toBe(6);
  });

  it("reconciliada como falhada, a mesma repetição retoma a referência sem efeitos novos", async () => {
    const { ProviderError } = await import("../invoicing/provider.js");
    mocks.provider.createCreditNote
      .mockImplementationOnce(() => {
        throw new ProviderError({ ambiguous: true, kind: "ambiguous" });
      })
      .mockImplementationOnce(async () => ({
        document: { externalId: "nc-1", number: "NC 9" },
      }));
    const { prisma, state } = fakePrisma(installTwoUnitSaleScenario());

    const first = await createCreditNoteForSale(
      prisma,
      "s1",
      singleUnitInput,
      "u1",
      log
    );
    expect(first.note.status).toBe("issuing");
    expect(state.stock.get("part-capa")).toBe(6);
    expect(state.salePayments).toHaveLength(1);

    // A reconciliação posterior marcou a primeira emissão fiscal como falhada;
    // a devolução física e o reembolso dessa operação já existem.
    state.creditNotes[0].status = "failed";
    const second = await createCreditNoteForSale(
      prisma,
      "s1",
      singleUnitInput,
      "u1",
      log
    );

    expect(second.note.id).toBe(first.note.id);
    expect(second.note.status).toBe("issued");
    expect(mocks.provider.createCreditNote).toHaveBeenCalledTimes(2);
    const references = mocks.provider.createCreditNote.mock.calls.map(
      (call) =>
        (call as unknown as [string, string, { reference: string }])[2]
          .reference
    );
    expect(references).toEqual(["VND-1-NC1", "VND-1-NC1"]);
    expect(state.creditNotes).toHaveLength(1);
    expect(state.salePayments).toHaveLength(1);
    expect(state.movements).toHaveLength(1);
    expect(state.stock.get("part-capa")).toBe(6);
  });

  it("nota falhada com efeitos bloqueia uma operação diferente até retomar a original", async () => {
    const { ProviderError } = await import("../invoicing/provider.js");
    mocks.provider.createCreditNote.mockImplementationOnce(() => {
      throw new ProviderError({ ambiguous: true, kind: "ambiguous" });
    });
    const { prisma, state } = fakePrisma(installTwoUnitSaleScenario());

    await createCreditNoteForSale(prisma, "s1", singleUnitInput, "u1", log);
    state.creditNotes[0].status = "failed";

    await expect(
      createCreditNoteForSale(
        prisma,
        "s1",
        { ...input, lines: [{ lineIndex: 1, quantity: 2 }] },
        "u1",
        log
      )
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mocks.provider.createCreditNote).toHaveBeenCalledTimes(1);
    expect(state.creditNotes).toHaveLength(1);
    expect(state.salePayments).toHaveLength(1);
    expect(state.movements).toHaveLength(1);
    expect(state.stock.get("part-capa")).toBe(6);
  });

  it("total acima do limite inteiro é recusado antes da escrita fiscal", async () => {
    mocks.provider.getDocument.mockImplementation(async () => ({
      externalId: "doc-1",
      kind: "FR",
      lines: [
        {
          description: "Equipamento industrial",
          quantity: 1,
          taxRateValue: 23,
          unitPriceNet: 99_999_999.99,
        },
      ],
      netTotal: 99_999_999.99,
      number: "FR 1",
      taxTotal: 22_999_999.9977,
    }));
    const { prisma, state } = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          ...saleEntity(),
          items: [
            {
              name: "Equipamento industrial",
              partId: null,
              quantity: 1,
              unitPrice: 122_999_999.99,
            },
          ],
        })),
      },
    });

    await expect(
      createCreditNoteForSale(
        prisma,
        "s1",
        {
          lines: [{ lineIndex: 0, quantity: 1 }],
          reason: "Devolução total",
          returnStock: false,
        },
        "u1",
        log
      )
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mocks.provider.createCreditNote).not.toHaveBeenCalled();
    expect(state.creditNotes).toHaveLength(0);
    expect(state.salePayments).toHaveLength(0);
    expect(state.movements).toHaveLength(0);
  });

  it("netTotal zero por desconto de 100% é recusado antes do crédito", async () => {
    mocks.provider.getDocument.mockImplementation(async () => ({
      ...documentRows(),
      netTotal: 0,
      taxTotal: 0,
    }));
    const { prisma, state } = fakePrisma();

    await expect(
      createCreditNoteForSale(prisma, "s1", input, "u1", log)
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mocks.provider.createCreditNote).not.toHaveBeenCalled();
    expect(state.creditNotes).toHaveLength(0);
    expect(state.salePayments).toHaveLength(0);
    expect(state.movements).toHaveLength(0);
  });

  it("taxTotal ausente com netTotal explícito é recusado antes da escrita fiscal", async () => {
    mocks.provider.getDocument.mockImplementation(async () => ({
      ...documentRows(),
      taxTotal: undefined as unknown as number,
    }));
    const { prisma, state } = fakePrisma();

    await expect(
      createCreditNoteForSale(prisma, "s1", input, "u1", log)
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mocks.provider.createCreditNote).not.toHaveBeenCalled();
    expect(state.creditNotes).toHaveLength(0);
    expect(state.salePayments).toHaveLength(0);
    expect(state.movements).toHaveLength(0);
  });

  it("IVA explicitamente zero continua válido", async () => {
    mocks.provider.getDocument.mockImplementation(async () => ({
      ...documentRows(),
      lines: [
        {
          description: "Serviço",
          quantity: 1,
          taxRateValue: 0,
          unitPriceNet: 100,
        },
      ],
      netTotal: 100,
      taxTotal: 0,
    }));
    const { prisma } = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          ...saleEntity(),
          items: [
            { name: "Serviço", partId: null, quantity: 1, unitPrice: 100 },
          ],
        })),
      },
    });

    const { note } = await createCreditNoteForSale(
      prisma,
      "s1",
      {
        lines: [{ lineIndex: 0, quantity: 1 }],
        reason: "Devolução isenta",
        returnStock: false,
      },
      "u1",
      log
    );
    expect(note.status).toBe("issued");
    expect(note.creditTotalCents).toBe(10_000);
  });

  it("taxRate ausente é recusado antes da escrita fiscal", async () => {
    mocks.provider.getDocument.mockImplementation(async () => ({
      ...documentRows(),
      lines: documentRows().lines.map((line) => ({
        ...line,
        taxRateValue: undefined as unknown as number,
      })),
    }));
    const { prisma, state } = fakePrisma();

    await expect(
      createCreditNoteForSale(prisma, "s1", input, "u1", log)
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mocks.provider.createCreditNote).not.toHaveBeenCalled();
    expect(state.creditNotes).toHaveLength(0);
    expect(state.salePayments).toHaveLength(0);
  });

  it("netTotal ausente com desconto global é recusado antes da escrita fiscal", async () => {
    mocks.provider.getDocument.mockImplementation(async () => ({
      ...documentRows(),
      globalDiscount: { value: 10, valueType: "percentage" },
      netTotal: undefined as unknown as number,
      taxTotal: undefined as unknown as number,
    }));
    const { prisma, state } = fakePrisma();

    await expect(
      createCreditNoteForSale(prisma, "s1", input, "u1", log)
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mocks.provider.createCreditNote).not.toHaveBeenCalled();
    expect(state.creditNotes).toHaveLength(0);
    expect(state.salePayments).toHaveLength(0);
    expect(state.movements).toHaveLength(0);
  });

  it("netTotal ausente mantém o cálculo pela soma das linhas", async () => {
    mocks.provider.getDocument.mockImplementation(async () => ({
      ...documentRows(),
      netTotal: undefined as unknown as number,
    }));
    const { prisma } = fakePrisma();

    const { note } = await createCreditNoteForSale(
      prisma,
      "s1",
      singleUnitInput,
      "u1",
      log
    );

    expect(note.status).toBe("issued");
    expect(note.creditTotalCents).toBe(1230);
  });

  it("lineIndex repetido é rejeitado pelo validador", () => {
    const result = createCreditNoteSchema.safeParse({
      lines: [
        { lineIndex: 0, quantity: 1 },
        { lineIndex: 0, quantity: 1 },
      ],
      reason: "Linha repetida",
      returnStock: true,
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(
      "validations.credit_note_duplicate_line"
    );
  });

  it("returnStock em falta é rejeitado pelo validador", () => {
    const result = createCreditNoteSchema.safeParse({
      lines: [{ lineIndex: 0, quantity: 1 }],
      reason: "Sem decisão de stock",
    });
    expect(result.success).toBe(false);
  });
});
