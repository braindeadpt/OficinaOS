import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decryptSecret: vi.fn(),
}));

vi.mock("../../lib/crypto.js", () => ({
  decryptSecret: mocks.decryptSecret,
}));

import { resettleJobIssuanceLock } from "../invoicing.service.js";

const SETTINGS = {
  cloudEntitlements: ["invoicing"],
  cloudSyncedAt: new Date(),
  invoicingAccount: "loja-fix",
  invoicingApiKeyEncrypted: "enc-key",
  invoicingEnabled: true,
  invoicingTaxName: "IVA23",
};

function jsonRes(status: number, body: object | null) {
  return Promise.resolve({
    json: () => Promise.resolve(body),
    ok: status >= 200 && status < 300,
    status,
  } as Response);
}

let fetchSpy: ReturnType<typeof vi.fn>;

const ADOPTED_DOC_URL = /invoice_receipts\/555\.json/;

const LOCKED_JOB = {
  id: "j1",
  invoiceDocId: null,
  invoiceIssuingAt: new Date(),
  jobCode: "JOB-77",
  customer: {
    id: "c1",
    name: "Ana",
    taxId: "123456789",
    email: "ana@example.com",
  },
};

function fakePrisma(jobRow: object | null = LOCKED_JOB) {
  return {
    job: {
      findUnique: vi.fn(async () => jobRow),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    jobPart: { findMany: vi.fn(async () => [{ totalCost: 30 }]) },
    jobRepair: { findMany: vi.fn(async () => [{ price: 99 }]) },
    shopSettings: {
      findUnique: vi.fn(async () => ({ ...SETTINGS })),
    },
  };
}

/** Lista do provider: com ou sem o documento do uid job:j1. */
function mockList(opts: {
  withDoc?: boolean;
  down?: boolean;
  draft?: boolean;
}) {
  fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
    const u = String(url);
    if (opts.down) {
      return Promise.reject(new Error("network down"));
    }
    if (u.includes("simplified_invoices.json")) {
      return jsonRes(200, { simplified_invoices: [] });
    }
    if (u.includes("invoice_receipts.json")) {
      return jsonRes(200, {
        invoice_receipts: opts.withDoc
          ? [
              {
                id: 555,
                inverted_sequence_number: "FR 2026/9",
                permalink: "https://ix/lnk",
                proprietary_uid: "job:j1",
                state: opts.draft ? "draft" : "final",
              },
            ]
          : [],
      });
    }
    if (u.includes("change-state")) {
      // já finalizado — o provider recusa e a adoção segue
      return jsonRes(422, { errors: [{ message: "already finalized" }] });
    }
    if (ADOPTED_DOC_URL.test(u) && init?.method !== "PUT") {
      // releitura do desconto adotado: 10%
      return jsonRes(200, {
        invoice_receipt: {
          id: 555,
          global_discount: { value: 10, value_type: "percentage" },
        },
      });
    }
    return jsonRes(500, null);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decryptSecret.mockReturnValue("secret-api-key");
  fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
});

describe("resettleJobIssuanceLock — janela de ambiguidade sem expiração", () => {
  it("documento existe no provider → adota-o e devolve invoiced", async () => {
    mockList({ withDoc: true });
    const prisma = fakePrisma();
    const result = await resettleJobIssuanceLock(prisma as never, {
      id: "j1",
      invoiceDocId: null,
      invoiceIssuingAt: LOCKED_JOB.invoiceIssuingAt,
    });
    expect(result).toBe("invoiced");
    // docId persistido — a reparação fica faturada, mutações recusadas
    const updates = (prisma.job.update as ReturnType<typeof vi.fn>).mock.calls;
    const full = updates.find(
      (c) => (c[0] as { data: { invoiceNumber?: string } }).data.invoiceNumber
    );
    expect(full).toBeTruthy();
    const data = (full as [{ data: Record<string, unknown> }])[0].data;
    expect(data.invoiceDocId).toBe("555");
    expect(data.invoiceNumber).toBe("FR 2026/9");
    // desconto real do documento: 10% sobre 129 = 12,90 → 1290 cêntimos
    expect(data.invoiceDiscountCents).toBe(1290);
  });

  it("documento não existe → limpa a marca e devolve mutable", async () => {
    mockList({ withDoc: false });
    const prisma = fakePrisma();
    const result = await resettleJobIssuanceLock(prisma as never, {
      id: "j1",
      invoiceDocId: null,
      invoiceIssuingAt: LOCKED_JOB.invoiceIssuingAt,
    });
    expect(result).toBe("mutable");
    const clear = (
      prisma.job.updateMany as ReturnType<typeof vi.fn>
    ).mock.calls.find(
      (c) =>
        (c[0] as { data: { invoiceIssuingAt?: unknown } }).data
          .invoiceIssuingAt === null
    );
    expect(clear).toBeTruthy();
    // e NENHUMA adoção aconteceu
    const adoption = (
      prisma.job.update as ReturnType<typeof vi.fn>
    ).mock.calls.find(
      (c) => (c[0] as { data: { invoiceDocId?: unknown } }).data.invoiceDocId
    );
    expect(adoption).toBeUndefined();
  });

  it("provider incontactável → unknown e a marca mantém-se", async () => {
    mockList({ down: true });
    const prisma = fakePrisma();
    const result = await resettleJobIssuanceLock(prisma as never, {
      id: "j1",
      invoiceDocId: null,
      invoiceIssuingAt: LOCKED_JOB.invoiceIssuingAt,
    });
    expect(result).toBe("unknown");
    // sem qualquer escrita — nem limpeza nem adoção
    expect(
      (prisma.job.update as ReturnType<typeof vi.fn>).mock.calls
    ).toHaveLength(0);
  });

  it("crash simulado: documento criado, registo local falhado — mutação seguinte adota", async () => {
    // Cenário do mentor: a emissão criou o documento no InvoiceXpress e o
    // processo morreu antes do registo local. A marca ficou na BD sem
    // docId. A tentativa seguinte (acrescentar acessório, editar valores,
    // faturar) resolve a ambiguidade: o documento é adotado e a mutação
    // fica recusada como JOB_INVOICED — o acessório NUNCA fica de fora
    // de uma fatura já emitida.
    mockList({ withDoc: true });
    const prisma = fakePrisma();
    const result = await resettleJobIssuanceLock(prisma as never, {
      id: "j1",
      invoiceDocId: null,
      invoiceIssuingAt: LOCKED_JOB.invoiceIssuingAt,
    });
    expect(result).toBe("invoiced");
    const updates = (prisma.job.update as ReturnType<typeof vi.fn>).mock.calls;
    const full = updates.find(
      (c) => (c[0] as { data: { invoiceDocId?: unknown } }).data.invoiceDocId
    );
    expect(full).toBeTruthy();
  });

  it("rascunho de emissão interrompida → INVOICE_DRAFT_PENDING, nunca finaliza nem adota", async () => {
    // Técnico sem permissão de faturação: o rascunho deixado pelo crash
    // mantém o bloqueio com mensagem própria — finalizar/apagar é só
    // no ecrã Faturar de quem tem permissão.
    mockList({ withDoc: true, draft: true });
    const prisma = fakePrisma();
    await expect(
      resettleJobIssuanceLock(prisma as never, {
        id: "j1",
        invoiceDocId: null,
        invoiceIssuingAt: LOCKED_JOB.invoiceIssuingAt,
      })
    ).rejects.toMatchObject({ code: "INVOICE_DRAFT_PENDING" });
    // nenhum finalize foi tentado nem nada persistido
    const finalizeCalls = fetchSpy.mock.calls.filter((c) =>
      String(c[0]).includes("change-state")
    );
    expect(finalizeCalls).toHaveLength(0);
    expect(
      (prisma.job.update as ReturnType<typeof vi.fn>).mock.calls
    ).toHaveLength(0);
  });

  it("documento finalizado → adotado por qualquer utilizador", async () => {
    mockList({ withDoc: true, draft: false });
    const prisma = fakePrisma();
    const result = await resettleJobIssuanceLock(prisma as never, {
      id: "j1",
      invoiceDocId: null,
      invoiceIssuingAt: LOCKED_JOB.invoiceIssuingAt,
    });
    expect(result).toBe("invoiced");
  });
});
