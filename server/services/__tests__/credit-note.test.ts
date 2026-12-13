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
  listCreditNotesForEntity,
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
    creditNotes: [],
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
    tradeIns: new Map([
      [
        "ti-1",
        {
          code: "RT-1",
          deviceBrand: "Marca",
          deviceModel: "Modelo",
          purchasePrice: 50,
          status: "SOLD",
        },
      ],
    ]),
  };
  const updateCreditNoteRow = ({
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
  };
  const tx = {
    $queryRaw: vi.fn(async () => []),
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
    tradeIn: {
      updateMany: vi.fn(
        ({
          data,
          where,
        }: {
          data: { status: string };
          where: { id: string; status: string };
        }) => {
          const row = state.tradeIns.get(where.id) as
            | { status: string }
            | undefined;
          if (!(row && row.status === where.status)) {
            return Promise.resolve({ count: 0 });
          }
          row.status = data.status;
          return Promise.resolve({ count: 1 });
        }
      ),
    },
    salePayment: {
      create: vi.fn(({ data }: { data: Record<string, unknown> }) => {
        state.salePayments.push(data);
        return Promise.resolve(data);
      }),
      findMany: vi.fn(
        async ({ where }: { where: { reference: string; saleId?: string } }) =>
          state.salePayments.filter(
            (row) =>
              row.reference === where.reference &&
              (!where.saleId || row.saleId === where.saleId) &&
              Number(row.amount) < 0
          )
      ),
    },
    payment: {
      create: vi.fn(({ data }: { data: Record<string, unknown> }) => {
        state.payments.push(data);
        return Promise.resolve(data);
      }),
      findMany: vi.fn(
        async ({ where }: { where: { reference: string; jobId?: string } }) =>
          state.payments.filter(
            (row) =>
              row.reference === where.reference &&
              (!where.jobId || row.jobId === where.jobId) &&
              Number(row.amount) < 0
          )
      ),
    },
    creditNote: {
      create: vi.fn(({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `cn-${state.creditNotes.length + 1}`, ...data };
        state.creditNotes.push(row);
        return Promise.resolve(row);
      }),
      update: vi.fn(updateCreditNoteRow),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ ...prisma, ...tx })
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
      update: vi.fn(updateCreditNoteRow),
    },
    sale: {
      findUnique: vi.fn(async () => ({
        ...saleEntity(),
        creditNotes: state.creditNotes.map((note) => ({
          creditTotalCents: note.creditTotalCents ?? 0,
          status: note.status,
        })),
        payments: [...saleEntity().payments, ...state.salePayments],
      })),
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
  let lastCreditDocument: Record<string, unknown> | null = null;
  mocks.provider.getDocument.mockImplementation(
    async (_id: string, kind?: string) =>
      kind === "NC" && lastCreditDocument ? lastCreditDocument : documentRows()
  );
  mocks.provider.listCreditNotes.mockImplementation(async () => ({
    creditNotes: [],
    creditedByLine: [],
  }));
  mocks.provider.createCreditNote.mockImplementation(
    async (
      originalId: string,
      originalKind: "FR" | "FS" | "FT",
      input: { lines: { lineIndex: number; quantity: number }[] }
    ) => {
      const original = (await mocks.provider.getDocument(
        originalId,
        originalKind
      )) as ReturnType<typeof documentRows>;
      const lines = input.lines.map((selection) => ({
        ...original.lines[selection.lineIndex],
        quantity: selection.quantity,
      }));
      lastCreditDocument = {
        externalId: "nc-9",
        kind: "NC",
        lines,
        number: "NC 9",
        state: "finalized",
      };
      return {
        document: lastCreditDocument,
        issuanceId: "iss-9",
      };
    }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  // mockImplementationOnce não consumido num teste que falha antes do POST
  // não pode contaminar o cenário seguinte.
  mocks.provider.createCreditNote.mockReset();
  mocks.provider.getDocument.mockReset();
  mocks.provider.listCreditNotes.mockReset();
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
    // Mesmo incerta, a devolução física aconteceu — mas o dinheiro só sai
    // quando a reconciliação confirmar o total fiscal autoritativo da NC.
    expect(state.stock.get("part-capa")).toBe(7);
    expect(note.creditTotalCents).toBe(0);
    expect(state.salePayments).toHaveLength(0);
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
          creditNotes: [],
          depositAmount: 0,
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

  it("uma rejeição da guarda antes do POST não é tratada como resultado incerto", async () => {
    const { acquireInvoicingWriteAuthorization } = await import(
      "../invoicing.service.js"
    );
    const { prisma } = fakePrisma();
    await createCreditNoteForSale(prisma, "s1", input, "u1", log);

    const guardCall = vi.mocked(acquireInvoicingWriteAuthorization).mock
      .calls[0];
    expect((guardCall?.[3] ?? {}) as Record<string, unknown>).not.toMatchObject(
      {
        ambiguousOnFailure: true,
      }
    );
  });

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
    mocks.provider.createCreditNote.mockImplementationOnce(() => {
      throw new ProviderError({ ambiguous: true, kind: "ambiguous" });
    });
    const { prisma, state } = fakePrisma();

    const first = await createCreditNoteForSale(prisma, "s1", input, "u1", log);
    expect(first.note.status).toBe("issuing");
    expect(state.creditNotes).toHaveLength(1);
    expect(state.salePayments).toHaveLength(0);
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
    expect(state.salePayments[0].amount).toBeCloseTo(-24.6, 2);
    expect(state.stock.get("part-capa")).toBe(7);
  });

  it("dois cliques concorrentes na mesma devolução emitem uma única nota", async () => {
    let finishPost!: () => void;
    const postGate = new Promise<{
      document: Record<string, unknown>;
    }>((resolve) => {
      finishPost = () =>
        resolve({
          document: {
            externalId: "nc-9",
            lines: [
              {
                quantity: 2,
                taxRateValue: 23,
                unitPriceNet: 10,
              },
            ],
            netTotal: 20,
            number: "NC 9",
            taxTotal: 4.6,
          },
        });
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
    expect(state.salePayments).toHaveLength(0);

    // A reconciliação posterior confirma a emissão fiscal e só então fecha
    // o valor local e o reembolso com o documento NC lido do serviço.
    const ncDocument = {
      externalId: "nc-9",
      kind: "NC",
      lines: [
        {
          description: "Capa",
          quantity: 1,
          taxRateValue: 23,
          unitPriceNet: 10,
        },
      ],
      netTotal: 10,
      number: "NC 9",
      taxTotal: 2.3,
    };
    const previousGetDocument =
      mocks.provider.getDocument.getMockImplementation();
    mocks.provider.getDocument.mockImplementation(async (id, kind) =>
      kind === "NC"
        ? ncDocument
        : previousGetDocument?.(id, kind as "FR" | "FS" | "FT")
    );
    mocks.provider.listCreditNotes.mockImplementation(async () => ({
      creditNotes: [
        {
          createdAt: "2026-01-01T10:00:00Z",
          externalId: "nc-9",
          issuanceId: "iss-9",
          lines: singleUnitInput.lines,
          number: "NC 9",
          reference: "VND-1-NC1",
          state: "finalized",
        },
      ],
      creditedByLine: [{ lineIndex: 1, quantity: 1 }],
    }));
    const reconciled = await listCreditNotesForEntity(prisma, {
      saleId: "s1",
    });
    expect(reconciled.items[0]).toMatchObject({
      creditTotalCents: 1230,
      status: "issued",
    });
    expect(state.salePayments).toHaveLength(1);
    expect(state.salePayments[0].amount).toBeCloseTo(-12.3, 2);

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
    expect(state.salePayments).toHaveLength(0);

    // A reconciliação posterior marcou a primeira emissão fiscal como falhada;
    // a devolução física já existe, sem reembolso porque nunca houve total
    // fiscal autoritativo confirmado.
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
    expect(state.salePayments[0].amount).toBeCloseTo(-12.3, 2);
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
    expect(state.salePayments).toHaveLength(0);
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

describe("credit-note.service — totais fiscais autoritativos", () => {
  const input = {
    lines: [{ lineIndex: 1, quantity: 2 }],
    reason: "Artigo com defeito",
    returnStock: true,
  };

  it("usa o par netTotal+taxTotal da NC mesmo sem taxRate nas linhas", async () => {
    mocks.provider.createCreditNote.mockImplementation(async () => ({
      document: {
        externalId: "nc-9",
        kind: "NC",
        // Linha sem taxRateValue — o total autoritativo vem dos agregados.
        lines: [{ quantity: 2, unitPriceNet: 10 }],
        netTotal: 20,
        number: "NC 9",
        taxTotal: 4.6,
      },
      issuanceId: "iss-9",
    }));
    const { prisma, state } = fakePrisma();
    const { note } = await createCreditNoteForSale(
      prisma,
      "s1",
      input,
      "u1",
      log
    );
    expect(note.status).toBe("issued");
    expect(note.creditTotalCents).toBe(2460);
    expect(state.salePayments).toHaveLength(1);
    expect(state.salePayments[0].amount).toBeCloseTo(-24.6, 2);
  });

  it("taxTotal em branco não é zero — a operação fica incógnita sem reembolso", async () => {
    const ncDocument = {
      externalId: "nc-9",
      kind: "NC",
      lines: [{ quantity: 2, taxRateValue: 23, unitPriceNet: 10 }],
      netTotal: 20,
      number: "NC 9",
      taxTotal: " ",
    };
    mocks.provider.createCreditNote.mockImplementation(async () => ({
      document: ncDocument,
      issuanceId: "iss-9",
    }));
    const previousGetDocument =
      mocks.provider.getDocument.getMockImplementation();
    mocks.provider.getDocument.mockImplementation(async (id, kind) =>
      kind === "NC"
        ? ncDocument
        : previousGetDocument?.(id, kind as "FR" | "FS" | "FT")
    );
    const { prisma, state } = fakePrisma();
    const { note } = await createCreditNoteForSale(
      prisma,
      "s1",
      input,
      "u1",
      log
    );
    expect(note.status).toBe("issuing");
    expect(note.creditTotalCents).toBe(0);
    expect(state.salePayments).toHaveLength(0);
  });

  it("netTotal em branco não cai no fallback das linhas — fica incógnita", async () => {
    const ncDocument = {
      externalId: "nc-9",
      kind: "NC",
      lines: [{ quantity: 2, taxRateValue: 23, unitPriceNet: 10 }],
      netTotal: " ",
      number: "NC 9",
      taxTotal: 0,
    };
    mocks.provider.createCreditNote.mockImplementation(async () => ({
      document: ncDocument,
      issuanceId: "iss-9",
    }));
    const previousGetDocument =
      mocks.provider.getDocument.getMockImplementation();
    mocks.provider.getDocument.mockImplementation(async (id, kind) =>
      kind === "NC"
        ? ncDocument
        : previousGetDocument?.(id, kind as "FR" | "FS" | "FT")
    );
    const { prisma, state } = fakePrisma();
    const { note } = await createCreditNoteForSale(
      prisma,
      "s1",
      input,
      "u1",
      log
    );
    // Um agregado presente mas inválido não é ausente: sem fallback para a
    // soma bruta das linhas, a operação fica por reconciliar e sem reembolso.
    expect(note.status).toBe("issuing");
    expect(note.creditTotalCents).toBe(0);
    expect(state.salePayments).toHaveLength(0);
  });

  it("agregado de tipo errado (booleano) não é IVA 0 — fica incógnita", async () => {
    // false passava pelo Number() como 0: uma NC com taxTotal false era
    // aceite como total positivo sem IVA. Tipos não fiscais falham fechado.
    const ncDocument = {
      externalId: "nc-11",
      kind: "NC",
      lines: [{ quantity: 2, taxRateValue: 23, unitPriceNet: 10 }],
      netTotal: 16.26,
      number: "NC 11",
      taxTotal: false as unknown as number,
    };
    mocks.provider.createCreditNote.mockImplementation(async () => ({
      document: ncDocument,
      issuanceId: "iss-11",
    }));
    const previousGetDocument =
      mocks.provider.getDocument.getMockImplementation();
    mocks.provider.getDocument.mockImplementation(async (id, kind) =>
      kind === "NC"
        ? ncDocument
        : previousGetDocument?.(id, kind as "FR" | "FS" | "FT")
    );
    const { prisma, state } = fakePrisma();
    const { note } = await createCreditNoteForSale(
      prisma,
      "s1",
      input,
      "u1",
      log
    );
    expect(note.status).toBe("issuing");
    expect(note.creditTotalCents).toBe(0);
    expect(state.salePayments).toHaveLength(0);
  });

  it("total autoritativo fora do intervalo da coluna fica incógnito, não órfão", async () => {
    // Sem o limite, a escrita local falhava depois do POST fiscal — a NC
    // existia no serviço sem linha recuperável. Um total fora do inteiro da
    // coluna é tratado como por verificar: a linha grava-se em 'issuing'.
    const ncDocument = {
      externalId: "nc-10",
      kind: "NC",
      lines: [{ quantity: 2, taxRateValue: 23, unitPriceNet: 10 }],
      netTotal: 99_999_999.99,
      number: "NC 10",
      taxTotal: 0,
    };
    mocks.provider.createCreditNote.mockImplementation(async () => ({
      document: ncDocument,
      issuanceId: "iss-10",
    }));
    const previousGetDocument =
      mocks.provider.getDocument.getMockImplementation();
    mocks.provider.getDocument.mockImplementation(async (id, kind) =>
      kind === "NC"
        ? ncDocument
        : previousGetDocument?.(id, kind as "FR" | "FS" | "FT")
    );
    const { prisma, state } = fakePrisma();
    const { note } = await createCreditNoteForSale(
      prisma,
      "s1",
      input,
      "u1",
      log
    );
    expect(note.status).toBe("issuing");
    expect(note.creditTotalCents).toBe(0);
    expect(note.creditDocId).toBe("nc-10");
    expect(state.salePayments).toHaveLength(0);
  });

  it("retoma com marca e modelo compridos cabe no livro de stock", async () => {
    const brand = "M".repeat(60);
    const model = "m".repeat(61);
    const { prisma, state } = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          ...saleEntity(),
          items: [
            {
              name: `${brand} ${model}`,
              partId: null,
              quantity: 1,
              tradeIn: {
                code: "RT-1",
                deviceBrand: brand,
                deviceModel: model,
                id: "ti-1",
                purchasePrice: 50,
              },
              unitPrice: 200,
            },
          ],
        })),
      },
    });
    mocks.provider.getDocument.mockImplementation(async () => ({
      externalId: "doc-1",
      kind: "FR",
      lines: [
        {
          description: `${brand} ${model}`,
          quantity: 1,
          taxRateValue: 23,
          unitPriceNet: 100,
        },
      ],
      netTotal: 100,
      number: "FR 1",
      taxTotal: 23,
    }));
    const { note } = await createCreditNoteForSale(
      prisma,
      "s1",
      {
        lines: [{ lineIndex: 0, quantity: 1 }],
        reason: "Devolução da retoma",
        returnStock: true,
      },
      "u1",
      log
    );
    expect(note.status).toBe("issued");
    const movement = state.movements.find(
      (row) => row.partCategory === "TRADE_IN"
    );
    expect(movement).toBeTruthy();
    expect((movement?.partName as string).length).toBeLessThanOrEqual(120);
    expect(movement?.tradeInId).toBe("ti-1");
  });

  it("retomada com leitura fiscal falhada volta a issuing com a identidade da NC", async () => {
    const singleUnitInput = {
      ...input,
      lines: [{ lineIndex: 1, quantity: 1 }],
    };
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
    state.creditNotes[0].status = "failed";

    // A retomada confirma o POST (há externalId) mas o documento não traz
    // totais e a releitura fiscal falha — é inconclusivo, nunca um erro
    // que deixe a nota presa em failed fora da reconciliação.
    mocks.provider.createCreditNote.mockImplementation(async () => ({
      document: {
        externalId: "nc-9",
        kind: "NC",
        lines: [],
        number: "NC 9",
      },
      issuanceId: "iss-9",
    }));
    mocks.provider.getDocument.mockImplementation((_id, kind) =>
      kind === "NC"
        ? Promise.reject(
            new ProviderError({ ambiguous: true, kind: "network" })
          )
        : Promise.resolve(documentRows())
    );

    const second = await createCreditNoteForSale(
      prisma,
      "s1",
      singleUnitInput,
      "u1",
      log
    );

    expect(second.note.status).toBe("issuing");
    expect(second.note.creditDocId).toBe("nc-9");
    expect(state.salePayments).toHaveLength(0);
  });
});

function hundredEuroDocument() {
  return {
    externalId: "doc-100",
    kind: "FR",
    lines: [
      {
        description: "Serviço",
        quantity: 1,
        taxRateValue: 0,
        unitPriceNet: 30,
      },
      {
        description: "Equipamento",
        quantity: 1,
        taxRateValue: 0,
        unitPriceNet: 70,
      },
    ],
    netTotal: 100,
    number: "FR 100",
    taxTotal: 0,
  };
}

function hundredEuroSale(payments: { amount: number; method: string }[]) {
  return {
    ...saleEntity(),
    invoiceDocId: "doc-100",
    items: [
      { name: "Serviço", partId: null, quantity: 1, unitPrice: 30 },
      { name: "Equipamento", partId: null, quantity: 1, unitPrice: 70 },
    ],
    payments,
  };
}

const hundredEuroCreditInput = {
  lines: [{ lineIndex: 1, quantity: 1 }],
  reason: "Devolução do equipamento",
  returnStock: false,
};

describe("credit-note.service — PR A dinheiro, totais e retomas", () => {
  it.each([
    ["fatura não paga", [], 0],
    ["fatura paga por inteiro", [{ amount: 100, method: "CASH" }], -70],
    ["fatura paga em parte", [{ amount: 50, method: "CASH" }], -20],
  ] as const)("%s: o reembolso é limitado ao cobrado a mais", async (_label, payments, expectedRefund) => {
    mocks.provider.getDocument.mockImplementation(async () =>
      hundredEuroDocument()
    );
    const { prisma, state } = fakePrisma({
      sale: { findUnique: vi.fn(async () => hundredEuroSale([...payments])) },
    });

    await createCreditNoteForSale(
      prisma,
      "s1",
      hundredEuroCreditInput,
      "u1",
      log
    );

    if (expectedRefund === 0) {
      expect(state.salePayments).toHaveLength(0);
    } else {
      expect(state.salePayments).toHaveLength(1);
      expect(state.salePayments[0].amount).toBeCloseTo(expectedRefund, 2);
    }
    expect(state.creditNotes[0]).toMatchObject({ creditTotalCents: 7000 });
  });

  it.each([
    ["reparação não paga", [], 0],
    ["reparação paga por inteiro", [{ amount: 100, method: "CASH" }], -70],
    ["reparação paga em parte", [{ amount: 50, method: "CASH" }], -20],
  ] as const)("%s: o reembolso é limitado ao cobrado a mais", async (_label, payments, expectedRefund) => {
    mocks.provider.getDocument.mockImplementation(async () =>
      hundredEuroDocument()
    );
    const { prisma, state } = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          depositAmount: 0,
          id: "j1",
          invoiceDocId: "doc-100",
          invoiceDocType: "FR",
          creditNotes: [],
          jobCode: "REP-100",
          payments: [...payments],
        })),
      },
      jobRepair: { findMany: vi.fn(async () => [{ id: "r1", quantity: 1 }]) },
      jobPart: {
        findMany: vi.fn(async () => [{ partId: null, quantity: 1 }]),
      },
    });

    await createCreditNoteForJob(
      prisma,
      "j1",
      hundredEuroCreditInput,
      "u1",
      log
    );

    if (expectedRefund === 0) {
      expect(state.payments).toHaveLength(0);
    } else {
      expect(state.payments).toHaveLength(1);
      expect(state.payments[0].amount).toBeCloseTo(expectedRefund, 2);
    }
    expect(state.creditNotes[0]).toMatchObject({ creditTotalCents: 7000 });
  });

  it("reparação paga em parte: o sinal conta como dinheiro cobrado", async () => {
    mocks.provider.getDocument.mockImplementation(async () =>
      hundredEuroDocument()
    );
    const { prisma, state } = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          depositAmount: 50,
          id: "j1",
          invoiceDocId: "doc-100",
          invoiceDocType: "FR",
          creditNotes: [],
          jobCode: "REP-100",
          payments: [],
        })),
      },
      jobRepair: { findMany: vi.fn(async () => [{ id: "r1", quantity: 1 }]) },
      jobPart: {
        findMany: vi.fn(async () => [{ partId: null, quantity: 1 }]),
      },
    });

    await createCreditNoteForJob(
      prisma,
      "j1",
      hundredEuroCreditInput,
      "u1",
      log
    );

    expect(state.payments).toHaveLength(1);
    expect(state.payments[0].amount).toBeCloseTo(-20, 2);
  });

  it("o total local e o reembolso vêm do documento da NC devolvido pelo serviço", async () => {
    mocks.provider.createCreditNote.mockImplementation(async () => ({
      document: {
        externalId: "nc-9",
        netTotal: 24.59,
        number: "NC 9",
        state: "finalized",
        taxTotal: 0,
      },
      issuanceId: "iss-9",
    }));
    const { prisma, state } = fakePrisma();

    const { note } = await createCreditNoteForSale(
      prisma,
      "s1",
      {
        lines: [{ lineIndex: 1, quantity: 2 }],
        reason: "Artigo com defeito",
        returnStock: false,
      },
      "u1",
      log
    );

    expect(note.creditTotalCents).toBe(2459);
    expect(state.salePayments[0].amount).toBeCloseTo(-24.59, 2);
  });

  it("documento original com total 0 € usa a mensagem clara da decisão", async () => {
    mocks.provider.getDocument.mockImplementation(async () => ({
      ...documentRows(),
      netTotal: 0,
      taxTotal: 0,
    }));
    const { prisma } = fakePrisma();

    await expect(
      createCreditNoteForSale(prisma, "s1", hundredEuroCreditInput, "u1", log)
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: {
        message: "Esta fatura tem total 0 €; não há nada a creditar.",
      },
    });
  });

  it("retoma devolvida volta a PURCHASED com movimento RETURN próprio", async () => {
    mocks.provider.getDocument.mockImplementation(async () =>
      hundredEuroDocument()
    );
    const { prisma, state } = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          ...hundredEuroSale([{ amount: 100, method: "CASH" }]),
          items: [
            { name: "Serviço", partId: null, quantity: 1, unitPrice: 30 },
            {
              name: "Equipamento retomado",
              partId: null,
              quantity: 1,
              tradeIn: {
                code: "RT-1",
                deviceBrand: "Marca",
                deviceModel: "Modelo",
                id: "ti-1",
                purchasePrice: 50,
              },
              tradeInId: "ti-1",
              unitPrice: 70,
            },
          ],
        })),
      },
    });

    await createCreditNoteForSale(
      prisma,
      "s1",
      { ...hundredEuroCreditInput, returnStock: true },
      "u1",
      log
    );

    expect(state.tradeIns.get("ti-1")).toMatchObject({ status: "PURCHASED" });
    expect(state.movements).toHaveLength(1);
    expect(state.movements[0]).toMatchObject({
      balanceAfter: 1,
      partCode: "RT-1",
      quantity: 1,
      tradeInId: "ti-1",
      type: "RETURN",
    });
  });

  it("as linhas da reparação são lidas com ordenação determinística", async () => {
    const jobRepairFindMany = vi.fn(async () => [{ id: "r1", quantity: 1 }]);
    const jobPartFindMany = vi.fn(async () => [{ partId: null, quantity: 1 }]);
    const { prisma } = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j1",
          invoiceDocId: "doc-1",
          invoiceDocType: "FR",
          creditNotes: [],
          depositAmount: 0,
          jobCode: "REP-7",
          payments: [{ amount: 159.9, method: "CASH" }],
        })),
      },
      jobPart: { findMany: jobPartFindMany },
      jobRepair: { findMany: jobRepairFindMany },
    });

    await createCreditNoteForJob(
      prisma,
      "j1",
      {
        lines: [{ lineIndex: 1, quantity: 1 }],
        reason: "Peça errada",
        returnStock: false,
      },
      "u1",
      log
    );

    const orderBy = [{ createdAt: "asc" }, { id: "asc" }];
    expect(jobRepairFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy })
    );
    expect(jobPartFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy })
    );
  });

  it("grava o método de reembolso escolhido numa venda paga por dois métodos", async () => {
    mocks.provider.getDocument.mockImplementation(async () =>
      hundredEuroDocument()
    );
    const { prisma, state } = fakePrisma({
      sale: {
        findUnique: vi.fn(async () =>
          hundredEuroSale([
            { amount: 60, method: "CASH" },
            { amount: 40, method: "CARD" },
          ])
        ),
      },
    });

    await createCreditNoteForSale(
      prisma,
      "s1",
      { ...hundredEuroCreditInput, refundMethod: "CARD" } as never,
      "u1",
      log
    );

    expect(state.salePayments[0]).toMatchObject({ method: "CARD" });
    expect(state.creditNotes[0]).toMatchObject({ refundMethod: "CARD" });
  });

  it("o método predominante líquido ignora o método já reembolsado", async () => {
    // Venda de 100€ paga 60€ numerário + 40€ cartão, com os 60€ de numerário
    // já reembolsados por uma NC anterior: só restam os 40€ do cartão — a
    // falta de escolha explícita grava CARD, não o numerário já devolvido.
    mocks.provider.getDocument.mockImplementation(async () =>
      hundredEuroDocument()
    );
    const { prisma, state } = fakePrisma({
      sale: {
        findUnique: vi.fn(async () =>
          hundredEuroSale([
            { amount: 60, method: "CASH" },
            { amount: 40, method: "CARD" },
            { amount: -60, method: "CASH" },
          ])
        ),
      },
    });

    await createCreditNoteForSale(
      prisma,
      "s1",
      hundredEuroCreditInput,
      "u1",
      log
    );

    const refund = state.salePayments.find(
      (payment) => (payment.amount as number) < 0
    );
    expect(refund?.method).toBe("CARD");
  });

  it("o método escolhido para o reembolso entra no pedido validado", () => {
    const result = createCreditNoteSchema.safeParse({
      lines: [{ lineIndex: 0, quantity: 1 }],
      reason: "Devolução",
      refundMethod: "CARD",
      returnStock: false,
    });
    expect(result.success).toBe(true);
    expect(
      (result as { data?: { refundMethod?: string } }).data?.refundMethod
    ).toBe("CARD");

    const invalid = createCreditNoteSchema.safeParse({
      lines: [{ lineIndex: 0, quantity: 1 }],
      reason: "Devolução",
      refundMethod: "BITCOIN",
      returnStock: false,
    });
    expect(invalid.success).toBe(false);
  });
});
