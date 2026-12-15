import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CreateInvoiceInput,
  DocumentKind,
  ExternalCustomer,
  ExternalDocument,
  InvoicingProvider,
  UpsertCustomerInput,
} from "../invoicing/provider.js";
import { ProviderError } from "../invoicing/provider.js";
import { upsertInvoicingSettings } from "../settings.service.js";

const mocks = vi.hoisted(() => ({
  decryptSecret: vi.fn(),
  emailConfigured: false,
  provider: null as InvoicingProvider | null,
  sendEmail: vi.fn(),
}));

vi.mock("../../lib/crypto.js", () => ({
  decryptSecret: mocks.decryptSecret,
}));

vi.mock("../../lib/email.js", () => ({
  isEmailConfigured: () => mocks.emailConfigured,
  sendEmail: mocks.sendEmail,
}));

vi.mock("../invoicing/factory.js", () => ({
  getInvoicingProvider: vi.fn(() => {
    if (!mocks.provider) {
      throw new Error("fake provider not configured");
    }
    return mocks.provider;
  }),
}));

import {
  issueInvoiceForJob,
  issueInvoiceForSale,
  recheckDocumentSettlement,
  resettleJobIssuanceLock,
  sendDocumentEmail,
  verifyDocumentTypeForReconciliation,
} from "../invoicing.service.js";

const SWITCHED_CUSTOMER_CODE_PATTERN = /^OFX-c1/;

const log = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
} as never;

class MemoryProvider implements InvoicingProvider {
  sendEmailCapability = true;

  get capabilities() {
    return {
      customers: true,
      modifiedSince: false,
      nativeIdempotency: false,
      sendEmail: this.sendEmailCapability,
      stock: false,
    } as const;
  }

  readonly provider = "moloni" as const;

  createInputs: CreateInvoiceInput[] = [];
  createValidationErrorOnce: ProviderError | null = null;
  documents: ExternalDocument[] = [];
  emailInputs: Array<{ docId: string; email: string; receiverOk: boolean }> =
    [];
  emptyFirstLookupAfterCreateOnce = false;
  failCreateAmbiguousOnce = false;
  failFindCustomerOnce = false;
  failTaxesOnce = false;
  finalizeDocumentPatch: Partial<ExternalDocument> | null = null;
  findDocumentPatch: Partial<ExternalDocument> | null = null;
  finalizeCalls = 0;
  replayExistingCreateOnce = false;
  settleLeavesFinalOnce = false;
  failFindCustomerNonAmbiguousOnce = false;
  findReferences: string[] = [];
  getDocumentPatch: Partial<ExternalDocument> | null = null;
  recoveryEmptyOnce = false;

  async testConnection() {
    await Promise.resolve();
    return { ok: true };
  }

  async listTaxes() {
    await Promise.resolve();
    if (this.failTaxesOnce) {
      this.failTaxesOnce = false;
      throw new ProviderError({
        kind: "provider",
        message: "falha definitiva",
      });
    }
    return [
      { externalId: "3967793", name: "IVA Normal", value: 23 },
      { externalId: "Isento", name: "Isento", value: 0 },
    ];
  }

  async findCustomerByCode(): Promise<ExternalCustomer | null> {
    await Promise.resolve();
    if (this.failFindCustomerNonAmbiguousOnce) {
      this.failFindCustomerNonAmbiguousOnce = false;
      throw new ProviderError({
        fields: [{ field: null, message: "campo interno do fornecedor" }],
        kind: "provider",
        providerStatus: 422,
        upstream: { body: "corpo confidencial do fornecedor" },
      });
    }
    if (this.failFindCustomerOnce) {
      this.failFindCustomerOnce = false;
      throw new ProviderError({
        ambiguous: true,
        fields: [{ field: null, message: "upstream internal detail" }],
        kind: "network",
        providerStatus: 504,
        upstream: { body: "gateway timeout html" },
      });
    }
    return null;
  }

  async createCustomer(input: UpsertCustomerInput): Promise<ExternalCustomer> {
    await Promise.resolve();
    return { externalId: "customer-1", name: input.name };
  }

  async updateCustomer(): Promise<void> {
    await Promise.resolve();
  }

  async createDocument(input: CreateInvoiceInput): Promise<ExternalDocument> {
    await Promise.resolve();
    this.createInputs.push(structuredClone(input));
    if (this.createValidationErrorOnce) {
      const error = this.createValidationErrorOnce;
      this.createValidationErrorOnce = null;
      throw error;
    }
    if (this.replayExistingCreateOnce) {
      const existing = this.documents.find(
        (doc) =>
          doc.kind === input.kind &&
          doc.reference === input.reference &&
          doc.idempotencyKey === input.idempotencyKey
      );
      if (existing) {
        this.replayExistingCreateOnce = false;
        return { ...existing };
      }
    }
    const doc: ExternalDocument = {
      externalId: `doc-${this.documents.length + 1}`,
      kind: input.kind,
      lines: input.lines.map((line) => ({
        itemCode: line.itemCode,
        quantity: line.quantity,
        taxName: line.taxExternalId,
        unitPriceNet: line.unitPriceNet,
      })),
      reference: input.reference,
      idempotencyKey: input.idempotencyKey,
      state: "draft",
    };
    this.documents.push(doc);
    if (this.failCreateAmbiguousOnce) {
      this.failCreateAmbiguousOnce = false;
      throw new ProviderError({
        ambiguous: true,
        kind: "network",
        providerStatus: 504,
      });
    }
    if (input.reference.includes("RECOVER")) {
      throw new ProviderError({
        ambiguous: true,
        fields: [{ field: null, message: "upstream internal detail" }],
        kind: "network",
        providerStatus: 504,
        upstream: { body: "gateway timeout html" },
      });
    }
    return { ...doc };
  }

  async findDocumentsByReference(
    reference: string,
    kind: DocumentKind
  ): Promise<ExternalDocument[]> {
    await Promise.resolve();
    this.findReferences.push(reference);
    if (this.recoveryEmptyOnce) {
      this.recoveryEmptyOnce = false;
      return [];
    }
    if (this.emptyFirstLookupAfterCreateOnce && this.createInputs.length > 0) {
      this.emptyFirstLookupAfterCreateOnce = false;
      return [];
    }
    return this.documents
      .filter((doc) => doc.kind === kind && doc.reference === reference)
      .map((doc) => ({ ...doc, ...(this.findDocumentPatch ?? {}) }));
  }

  async getDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument> {
    await Promise.resolve();
    const doc = this.documents.find(
      (d) => d.externalId === externalId && d.kind === kind
    );
    if (!doc) {
      throw new ProviderError({ kind: "not_found" });
    }
    return { ...doc, ...(this.getDocumentPatch ?? {}) };
  }

  async finalizeDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument> {
    await Promise.resolve();
    this.finalizeCalls += 1;
    const doc = this.documents.find(
      (d) => d.externalId === externalId && d.kind === kind
    );
    if (!doc) {
      throw new ProviderError({ kind: "not_found" });
    }
    doc.state = "final";
    doc.number = `FS 2026/${externalId}`;
    doc.permalink = `https://provider.example/${externalId}`;
    return { ...doc, ...(this.finalizeDocumentPatch ?? {}) };
  }

  async settleDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument> {
    await Promise.resolve();
    const doc = this.documents.find(
      (d) => d.externalId === externalId && d.kind === kind
    );
    if (!doc) {
      throw new ProviderError({ kind: "not_found" });
    }
    if (this.settleLeavesFinalOnce) {
      this.settleLeavesFinalOnce = false;
      return { ...doc, state: "final" };
    }
    doc.state = "settled";
    return { ...doc };
  }

  async discardDraftDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument> {
    const doc = await this.getDocument(externalId, kind);
    return { ...doc, state: "deleted" };
  }

  async getDocumentPdf(): Promise<{ bytes: Uint8Array }> {
    await Promise.resolve();
    return { bytes: new Uint8Array([1]) };
  }

  async sendDocumentByEmail(
    externalId: string,
    _kind: DocumentKind,
    message: { body: string; email: string; subject: string }
  ): Promise<void> {
    await Promise.resolve();
    this.emailInputs.push({
      docId: externalId,
      email: message.email,
      receiverOk: this instanceof MemoryProvider,
    });
  }
}

function fakePrisma(
  sale: Record<string, unknown>,
  settingsPatch: Record<string, unknown> = {}
) {
  const matchesWhere = (
    row: Record<string, unknown>,
    where: Record<string, unknown> = {}
  ) =>
    Object.entries(where).every(([key, value]) =>
      value === null ? row[key] === null : row[key] === value
    );
  const projectRow = (
    row: Record<string, unknown>,
    select?: Record<string, boolean>
  ) => {
    if (!select) {
      return { ...row };
    }
    return Object.fromEntries(
      Object.keys(select).map((key) => [key, row[key]])
    );
  };
  const saleStore = {
    findFirst: vi.fn(
      async (args?: {
        select?: Record<string, boolean>;
        where?: Record<string, unknown>;
      }) =>
        matchesWhere(sale, args?.where) ? projectRow(sale, args?.select) : null
    ),
    findUnique: vi.fn(async () => sale),
    update: vi.fn(async (args: { data?: Record<string, unknown> }) => {
      await Promise.resolve();
      Object.assign(sale, args?.data);
      return { ...sale };
    }),
    updateMany: vi.fn(
      async (args?: {
        data?: Record<string, unknown>;
        where?: Record<string, unknown>;
      }) => {
        await Promise.resolve();
        if (!matchesWhere(sale, args?.where)) {
          return { count: 0 };
        }
        Object.assign(sale, args?.data);
        return { count: 1 };
      }
    ),
  };
  const prisma = {
    customer: { update: vi.fn(async () => ({})) },
    job: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    jobPart: { findMany: vi.fn(async () => []) },
    jobRepair: { findMany: vi.fn(async () => []) },
    sale: saleStore,
    shopSettings: {
      findUnique: vi.fn(async () => ({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted: "enc-cloud-token",
        invoicingEnabled: true,
        invoicingProvider: "memory",
        invoicingTaxExternalId: "3967793",
        invoicingTaxName: "IVA Normal",
        ...settingsPatch,
      })),
    },
  };
  return {
    ...prisma,
    $transaction: vi.fn(async (operations: Promise<unknown>[]) =>
      Promise.all(operations)
    ),
  } as never;
}

function saleFor(input: { id: string; saleCode: string; margin?: boolean }) {
  const item = input.margin
    ? {
        itemCode: "RET-2026-000001",
        lineTotal: 223,
        name: "iPhone usado",
        quantity: 1,
        taxExemptionReason: "M13",
        tradeInId: "ti-1",
        unitPrice: 223,
      }
    : {
        itemCode: "ART-1",
        lineTotal: 123,
        name: "Capa",
        quantity: 1,
        unitPrice: 123,
      };
  return {
    customer: null,
    id: input.id,
    invoiceDocId: null,
    invoiceDocType: null,
    invoiceSettlementOutcomeUnknown: false,
    invoiceSettlementPending: false,
    items: [item],
    payments: [{ amount: item.lineTotal, method: "CARD" }],
    saleCode: input.saleCode,
  };
}

function fakeJobPrisma(
  settingsPatch: Record<string, unknown> = {},
  jobPatch: Record<string, unknown> = {}
) {
  return {
    customer: { update: vi.fn(async () => ({})) },
    job: {
      findUnique: vi.fn(async () => ({
        customer: {
          email: "ana@example.com",
          id: "c1",
          invoicingClientCode: null,
          name: "Ana",
          taxId: "123456789",
        },
        depositAmount: 0,
        id: "j1",
        invoiceDocId: null,
        jobCode: "JOB-77",
        payments: [{ amount: 129, method: "CARD" }],
        status: "IN_PROGRESS",
        ...jobPatch,
      })),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    jobPart: { findMany: vi.fn(async () => []) },
    jobRepair: {
      findMany: vi.fn(async () => [
        { itemCode: null, price: 129, repairName: "Ecrã" },
      ]),
    },
    sale: {
      findUnique: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
    },
    shopSettings: {
      findUnique: vi.fn(async () => ({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted: "enc-cloud-token",
        invoicingEnabled: true,
        invoicingProvider: "memory",
        invoicingTaxExternalId: "3967793",
        invoicingTaxName: "IVA Normal",
        ...settingsPatch,
      })),
    },
  } as never;
}

let provider: MemoryProvider;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decryptSecret.mockReturnValue("secret-key");
  provider = new MemoryProvider();
  mocks.provider = provider;
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error(
        "o serviço não pode falar diretamente com um fornecedor HTTP"
      );
    })
  );
});

describe("invoicing.service com fornecedor falso em memória", () => {
  it("emite M13 com imposto explícito e pagamentos sem uma chamada InvoiceXpress", async () => {
    vi.spyOn(provider, "listTaxes").mockResolvedValue([
      { externalId: "3967793", name: "IVA Normal", value: 23 },
    ]);
    const prisma = fakePrisma(
      saleFor({ id: "s-m13", saleCode: "VND-M13", margin: true })
    );

    const issued = await issueInvoiceForSale(prisma, "s-m13", log);

    expect(issued).toMatchObject({ docType: "FS", settled: true });
    expect(provider.createInputs).toHaveLength(1);
    const input = provider.createInputs[0];
    expect(input).toMatchObject({
      documentTaxExemptionCode: "M13",
      kind: "FS",
      payments: [{ amount: 223, method: "CARD" }],
      reference: "VND-M13",
    });
    expect(input.lines[0]).toMatchObject({
      taxExemptionCode: "M13",
      unitPriceNet: 223,
    });
    expect(input.lines[0].taxExternalId).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("create de FS sem estado relê o rascunho antes de liquidar", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-create-stateless-read", saleCode: "VND-CREATE-READ" })
    );
    const createDocument = provider.createDocument.bind(provider);
    vi.spyOn(provider, "createDocument").mockImplementationOnce(
      async (input) => {
        const created = await createDocument(input);
        const { state: _omittedState, ...withoutState } = created;
        return withoutState;
      }
    );
    const settleSpy = vi.spyOn(provider, "settleDocument");

    const issued = await issueInvoiceForSale(
      prisma,
      "s-create-stateless-read",
      log
    );

    expect(issued.settled).toBe(true);
    expect(provider.finalizeCalls).toBe(1);
    expect(settleSpy).toHaveBeenCalledTimes(1);
  });

  it("create de FS sem estado e releitura inconclusiva não liquida", async () => {
    const prisma = fakePrisma(
      saleFor({
        id: "s-create-stateless-inconclusive",
        saleCode: "VND-CREATE-INCONCLUSIVE",
      })
    );
    provider.getDocumentPatch = { state: null };
    const createDocument = provider.createDocument.bind(provider);
    vi.spyOn(provider, "createDocument").mockImplementationOnce(
      async (input) => {
        const created = await createDocument(input);
        const { state: _omittedState, ...withoutState } = created;
        return withoutState;
      }
    );
    const settleSpy = vi.spyOn(provider, "settleDocument");

    const issued = await issueInvoiceForSale(
      prisma,
      "s-create-stateless-inconclusive",
      log
    );

    expect(issued.settled).toBe(false);
    expect(issued.settlementOutcomeUnknown).toBe(true);
    expect(settleSpy).not.toHaveBeenCalled();
  });

  it("resposta de liquidação sem estado liquidado cria pendência recuperável", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-settle-unconfirmed", saleCode: "VND-SETTLE-UNCONF" })
    );
    provider.settleLeavesFinalOnce = true;

    const issued = await issueInvoiceForSale(
      prisma,
      "s-settle-unconfirmed",
      log
    );

    expect(issued.settled).toBe(false);
    expect(provider.createInputs).toHaveLength(1);
  });

  it("guarda liquidação pendente e a re-verificação limpa uma FS já liquidada sem novo write", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-settle-pending", saleCode: "VND-SETTLE-PENDING" })
    );
    const settleSpy = vi
      .spyOn(provider, "settleDocument")
      .mockRejectedValueOnce(
        new ProviderError({ ambiguous: true, kind: "network" })
      );

    const issued = await issueInvoiceForSale(prisma, "s-settle-pending", log);

    expect(issued.settled).toBe(false);
    const saleMock = (
      prisma as unknown as {
        sale: {
          update: ReturnType<typeof vi.fn>;
          updateMany: ReturnType<typeof vi.fn>;
        };
      }
    ).sale;
    const fullWrite = saleMock.update.mock.calls.find(
      (call) => call[0]?.data?.invoiceNumber !== undefined
    );
    expect(fullWrite?.[0]?.data?.invoiceSettlementPending).toBe(true);

    const doc = provider.documents.find(
      (row) => row.externalId === issued.docId
    );
    if (!doc) {
      throw new Error("documento de teste em falta");
    }
    doc.state = "settled";

    await expect(
      recheckDocumentSettlement(prisma, issued.docId, "FS")
    ).resolves.toEqual({ settled: true });

    expect(settleSpy).toHaveBeenCalledTimes(1);
    expect(saleMock.updateMany).toHaveBeenCalledWith({
      data: {
        invoiceSettlementOutcomeUnknown: false,
        invoiceSettlementPending: false,
      },
      where: {
        invoiceDocId: issued.docId,
        invoiceDocType: "FS",
        invoiceSettlementPending: true,
      },
    });
  });

  it("re-verificação liquida uma FS final pendente e limpa a marca durável", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-settle-retry", saleCode: "VND-SETTLE-RETRY" })
    );
    const settleSpy = vi
      .spyOn(provider, "settleDocument")
      .mockRejectedValueOnce(new ProviderError({ kind: "validation" }));

    const issued = await issueInvoiceForSale(prisma, "s-settle-retry", log);
    expect(issued.settled).toBe(false);

    await expect(
      recheckDocumentSettlement(prisma, issued.docId, "FS")
    ).resolves.toEqual({ settled: true });

    expect(settleSpy).toHaveBeenCalledTimes(2);
    const saleMock = (
      prisma as unknown as { sale: { updateMany: ReturnType<typeof vi.fn> } }
    ).sale;
    expect(saleMock.updateMany).toHaveBeenNthCalledWith(1, {
      data: {
        invoiceSettlementOutcomeUnknown: true,
        invoiceSettlementPending: true,
      },
      where: {
        invoiceDocId: issued.docId,
        invoiceDocType: "FS",
        invoiceSettlementPending: true,
      },
    });
    expect(saleMock.updateMany).toHaveBeenCalledWith({
      data: {
        invoiceSettlementOutcomeUnknown: false,
        invoiceSettlementPending: false,
      },
      where: {
        invoiceDocId: issued.docId,
        invoiceDocType: "FS",
        invoiceSettlementPending: true,
      },
    });
  });

  it("não envia segunda liquidação quando um timeout anterior continua por confirmar", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-settle-race", saleCode: "VND-SETTLE-RACE" })
    );
    const settleSpy = vi
      .spyOn(provider, "settleDocument")
      .mockRejectedValueOnce(
        new ProviderError({ ambiguous: true, kind: "network" })
      );

    const issued = await issueInvoiceForSale(prisma, "s-settle-race", log);
    expect(issued).toMatchObject({
      settled: false,
      settlementOutcomeUnknown: true,
    });
    const initialSaleMock = (
      prisma as unknown as { sale: { update: ReturnType<typeof vi.fn> } }
    ).sale;
    const initialFullWrite = initialSaleMock.update.mock.calls.find(
      (call) => call[0]?.data?.invoiceNumber !== undefined
    );
    expect(initialFullWrite?.[0]?.data?.invoiceSettlementOutcomeUnknown).toBe(
      true
    );
    vi.mocked(
      (prisma as unknown as { sale: { findFirst: ReturnType<typeof vi.fn> } })
        .sale.findFirst
    ).mockResolvedValue({ invoiceSettlementOutcomeUnknown: true });

    // Mesmo lendo a fatura como final/por pagar, a corrida não fica provada:
    // a primeira liquidação pode ainda estar em curso no fornecedor.
    await expect(
      recheckDocumentSettlement(prisma, issued.docId, "FS")
    ).resolves.toEqual({ settled: false });

    expect(settleSpy).toHaveBeenCalledTimes(1);
    const saleMock = (
      prisma as unknown as { sale: { updateMany: ReturnType<typeof vi.fn> } }
    ).sale;
    expect(saleMock.updateMany).toHaveBeenCalledWith({
      data: {
        invoiceSettlementOutcomeUnknown: true,
        invoiceSettlementPending: true,
      },
      where: {
        invoiceDocId: issued.docId,
        invoiceDocType: "FS",
        invoiceSettlementPending: true,
      },
    });
  });

  it("não liquida quando a releitura omite o estado final do documento", async () => {
    const sale = saleFor({
      id: "s-settle-stateless",
      saleCode: "VND-SETTLE-NOSTATE",
    });
    Object.assign(sale, {
      invoiceDocId: "doc-stateless",
      invoiceDocType: "FS",
      invoiceSettlementPending: true,
    });
    const prisma = fakePrisma(sale);
    provider.documents.push({
      externalId: "doc-stateless",
      kind: "FS",
      reference: "VND-SETTLE-NOSTATE",
    });
    const settleSpy = vi.spyOn(provider, "settleDocument");

    await expect(
      recheckDocumentSettlement(prisma, "doc-stateless", "FS")
    ).resolves.toEqual({ settled: false });

    expect(settleSpy).not.toHaveBeenCalled();
  });

  it("replay de create já final não envia uma segunda liquidação", async () => {
    const sale = saleFor({
      id: "s-replay-final",
      saleCode: "VND-REPLAY-FINAL",
    });
    const prisma = fakePrisma(sale);
    provider.documents.push({
      externalId: "doc-replay-final",
      idempotencyKey: "sale:s-replay-final",
      kind: "FS",
      reference: "VND-REPLAY-FINAL",
      state: "final",
    });
    provider.replayExistingCreateOnce = true;
    const settleSpy = vi.spyOn(provider, "settleDocument");

    const issued = await issueInvoiceForSale(prisma, "s-replay-final", log);

    expect(issued).toMatchObject({
      docId: "doc-replay-final",
      settled: false,
      settlementOutcomeUnknown: true,
    });
    expect(settleSpy).not.toHaveBeenCalled();
    expect(sale).toMatchObject({
      invoiceDocId: "doc-replay-final",
      invoiceSettlementOutcomeUnknown: true,
      invoiceSettlementPending: true,
    });
  });

  it("replay de create já liquidado confirma sem nova liquidação", async () => {
    const sale = saleFor({
      id: "s-replay-settled",
      saleCode: "VND-REPLAY-SETTLED",
    });
    const prisma = fakePrisma(sale);
    provider.documents.push({
      externalId: "doc-replay-settled",
      idempotencyKey: "sale:s-replay-settled",
      kind: "FS",
      reference: "VND-REPLAY-SETTLED",
      state: "settled",
    });
    provider.replayExistingCreateOnce = true;
    const settleSpy = vi.spyOn(provider, "settleDocument");

    const issued = await issueInvoiceForSale(prisma, "s-replay-settled", log);

    expect(issued).toMatchObject({
      docId: "doc-replay-settled",
      settled: true,
      settlementOutcomeUnknown: false,
    });
    expect(settleSpy).not.toHaveBeenCalled();
    expect(sale).toMatchObject({
      invoiceDocId: "doc-replay-settled",
      invoiceSettlementOutcomeUnknown: false,
      invoiceSettlementPending: false,
    });
  });

  it("liga a FS finalizada quando só a liquidação é recusada antes da escrita", async () => {
    const sale = saleFor({
      id: "s-settle-refused",
      saleCode: "VND-SETTLE-REFUSED",
    });
    const prisma = fakePrisma(sale);
    const settingsStore = (
      prisma as unknown as {
        shopSettings: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).shopSettings;
    let invoicingEnabled = true;
    settingsStore.findUnique.mockImplementation(() =>
      Promise.resolve({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted: "enc-cloud-token",
        invoicingEnabled,
        invoicingProvider: "memory",
        invoicingTaxExternalId: "3967793",
        invoicingTaxName: "IVA Normal",
      })
    );
    vi.spyOn(provider, "finalizeDocument").mockImplementationOnce(
      async (docId, kind) => {
        invoicingEnabled = false;
        return await MemoryProvider.prototype.finalizeDocument.call(
          provider,
          docId,
          kind
        );
      }
    );
    const settleSpy = vi.spyOn(provider, "settleDocument");

    const issued = await issueInvoiceForSale(prisma, "s-settle-refused", log);

    expect(issued).toMatchObject({
      docType: "FS",
      settled: false,
      settlementOutcomeUnknown: false,
    });
    expect(settleSpy).not.toHaveBeenCalled();
    expect(sale).toMatchObject({
      invoiceDocId: issued.docId,
      invoiceSettlementOutcomeUnknown: false,
      invoiceSettlementPending: true,
    });
  });

  it("não chama o provider se a intenção durável de liquidação falhar", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-settle-intent", saleCode: "VND-SETTLE-INTENT" })
    );
    provider.documents.push({
      externalId: "doc-intent",
      kind: "FS",
      reference: "VND-SETTLE-INTENT",
      state: "final",
    });
    const saleMock = (
      prisma as unknown as { sale: { updateMany: ReturnType<typeof vi.fn> } }
    ).sale;
    saleMock.updateMany.mockRejectedValueOnce(new Error("db down"));
    const settleSpy = vi.spyOn(provider, "settleDocument");

    await expect(
      recheckDocumentSettlement(prisma, "doc-intent", "FS")
    ).rejects.toThrow("db down");

    expect(settleSpy).not.toHaveBeenCalled();
  });

  it("fallback de metadados também grava o tipo do documento", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-fallback-type", saleCode: "VND-FALLBACK-TYPE" })
    );
    const saleMock = (
      prisma as unknown as { sale: { update: ReturnType<typeof vi.fn> } }
    ).sale;
    saleMock.update
      .mockRejectedValueOnce(new Error("missing optional column"))
      .mockResolvedValueOnce({});

    await expect(
      issueInvoiceForSale(prisma, "s-fallback-type", log)
    ).rejects.toThrow("missing optional column");

    expect(saleMock.update).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({ invoiceDocType: "FS" }),
      })
    );
  });

  it("snapshot do pré-voo não contorna a desativação da faturação", async () => {
    const prisma = fakeJobPrisma();
    const settingsMock = (
      prisma as unknown as {
        shopSettings: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).shopSettings.findUnique;
    let settingsReads = 0;
    settingsMock.mockImplementation(() => {
      settingsReads += 1;
      return Promise.resolve({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted: "enc-cloud-token",
        invoicingEnabled: settingsReads <= 2,
        invoicingProvider: "memory",
        invoicingTaxExternalId: "3967793",
        invoicingTaxName: "IVA Normal",
      });
    });

    await expect(issueInvoiceForJob(prisma, "j1", log)).rejects.toMatchObject({
      code: "INVOICING_NOT_CONFIGURED",
    });

    expect(provider.createInputs).toHaveLength(0);
    expect(provider.finalizeCalls).toBe(0);
    expect(provider.documents).toHaveLength(0);
  });

  it("desativação depois do pré-voo bloqueia o create", async () => {
    const prisma = fakeJobPrisma();
    let invoicingEnabled = true;
    const settingsMock = (
      prisma as unknown as {
        shopSettings: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).shopSettings.findUnique;
    settingsMock.mockImplementation(() =>
      Promise.resolve({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted: "enc-cloud-token",
        invoicingEnabled,
        invoicingProvider: "memory",
        invoicingTaxExternalId: "3967793",
        invoicingTaxName: "IVA Normal",
      })
    );
    vi.spyOn(provider, "listTaxes").mockImplementation(async () => {
      invoicingEnabled = false;
      return await MemoryProvider.prototype.listTaxes.call(provider);
    });

    await expect(issueInvoiceForJob(prisma, "j1", log)).rejects.toMatchObject({
      code: "INVOICING_NOT_CONFIGURED",
    });

    expect(provider.createInputs).toHaveLength(0);
    expect(provider.finalizeCalls).toBe(0);
    expect(provider.documents).toHaveLength(0);
  });

  it("desativação depois do create bloqueia o finalize como resultado desconhecido", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-disable-finalize", saleCode: "VND-DISABLE-FINALIZE" })
    );
    let invoicingEnabled = true;
    const settingsMock = (
      prisma as unknown as {
        shopSettings: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).shopSettings.findUnique;
    settingsMock.mockImplementation(() =>
      Promise.resolve({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted: "enc-cloud-token",
        invoicingEnabled,
        invoicingProvider: "memory",
        invoicingTaxExternalId: "3967793",
        invoicingTaxName: "IVA Normal",
      })
    );
    vi.spyOn(provider, "createDocument").mockImplementation(async (input) => {
      const document = await MemoryProvider.prototype.createDocument.call(
        provider,
        input
      );
      invoicingEnabled = false;
      return document;
    });

    await expect(
      issueInvoiceForSale(prisma, "s-disable-finalize", log)
    ).rejects.toMatchObject({ code: "INVOICING_OUTCOME_UNKNOWN" });

    expect(provider.createInputs).toHaveLength(1);
    expect(provider.finalizeCalls).toBe(0);
    expect(provider.documents[0]?.state).toBe("draft");
  });

  it("a desativação espera pelo write em curso e bloqueia o seguinte", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-disable-mutex", saleCode: "VND-DISABLE-MUTEX" })
    );
    const settingsStore = (
      prisma as unknown as {
        shopSettings: {
          findUnique: ReturnType<typeof vi.fn>;
          upsert?: ReturnType<typeof vi.fn>;
        };
      }
    ).shopSettings;
    let invoicingEnabled = true;
    settingsStore.findUnique.mockImplementation(() =>
      Promise.resolve({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted: "enc-cloud-token",
        invoicingEnabled,
        invoicingProvider: "memory",
        invoicingTaxExternalId: "3967793",
        invoicingTaxName: "IVA Normal",
      })
    );
    const upsertSpy = vi.fn(async () => {
      await Promise.resolve();
      invoicingEnabled = false;
      return {};
    });
    settingsStore.upsert = upsertSpy;
    let createStarted!: () => void;
    let releaseCreate!: () => void;
    const started = new Promise<void>((resolve) => {
      createStarted = resolve;
    });
    const blockedCreate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    vi.spyOn(provider, "createDocument").mockImplementationOnce(
      async (input) => {
        createStarted();
        await blockedCreate;
        return await MemoryProvider.prototype.createDocument.call(
          provider,
          input
        );
      }
    );

    const issuance = issueInvoiceForSale(prisma, "s-disable-mutex", log);
    await started;
    const disableUpdate = upsertInvoicingSettings(prisma, { enabled: false });
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    expect(upsertSpy).not.toHaveBeenCalled();

    releaseCreate();
    await expect(issuance).rejects.toMatchObject({
      code: "INVOICING_OUTCOME_UNKNOWN",
    });
    await disableUpdate;
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(provider.finalizeCalls).toBe(0);
  });

  it("snapshot do pré-voo não reutiliza credenciais substituídas antes da escrita", async () => {
    const prisma = fakeJobPrisma();
    mocks.decryptSecret.mockImplementation((value: string) =>
      value === "enc-cloud-token-new" ? "new-key" : "secret-key"
    );
    const settingsMock = (
      prisma as unknown as {
        shopSettings: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).shopSettings.findUnique;
    let settingsReads = 0;
    settingsMock.mockImplementation(() => {
      settingsReads += 1;
      return Promise.resolve({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted:
          settingsReads <= 2 ? "enc-cloud-token" : "enc-cloud-token-new",
        invoicingEnabled: true,
        invoicingProvider: "memory",
        invoicingTaxExternalId: "3967793",
        invoicingTaxName: "IVA Normal",
      });
    });

    await expect(issueInvoiceForJob(prisma, "j1", log)).rejects.toMatchObject({
      code: "CLOUD_NOT_PAIRED",
    });

    expect(provider.createInputs).toHaveLength(0);
    expect(provider.finalizeCalls).toBe(0);
    expect(provider.documents).toHaveLength(0);
  });

  it("falha da ligação com marca de emissão anterior continua um resultado desconhecido", async () => {
    const prisma = fakeJobPrisma(
      {},
      { invoiceIssuingAt: new Date(Date.now() - 10 * 60 * 1000) }
    );
    const fetchConnection = vi
      .fn()
      .mockRejectedValueOnce(
        new ProviderError({ ambiguous: true, kind: "network" })
      );
    Object.assign(provider, { fetchConnection });

    await expect(
      issueInvoiceForJob(prisma, "j-stale-lock", log)
    ).rejects.toMatchObject({
      code: "INVOICING_OUTCOME_UNKNOWN",
    });

    expect(provider.createInputs).toHaveLength(0);
    expect(provider.finalizeCalls).toBe(0);
    expect(provider.documents).toHaveLength(0);
  });

  it("recusa da ligação com marca anterior mantém a reparação bloqueada para recuperação", async () => {
    const prisma = fakeJobPrisma(
      {},
      { invoiceIssuingAt: new Date(Date.now() - 10 * 60 * 1000) }
    );
    const connection = {
      account: "Empresa Demonstração",
      accountKey: "10",
      capabilities: {
        customers: true,
        modifiedSince: false,
        nativeIdempotency: false,
        sendEmail: false,
        stock: false,
      },
      provider: "moloni",
      status: "connected",
    } as const;
    const fetchConnection = vi
      .fn()
      .mockResolvedValueOnce(connection)
      .mockResolvedValueOnce({ ...connection, accountKey: "11" });
    Object.assign(provider, { fetchConnection });

    await expect(
      issueInvoiceForJob(prisma, "j-stale-mismatch", log)
    ).rejects.toMatchObject({ code: "INVOICING_NOT_CONFIGURED" });

    await expect(
      resettleJobIssuanceLock(prisma, {
        id: "j-stale-mismatch",
        invoiceDocId: null,
        invoiceIssuingAt: null,
      })
    ).resolves.toBe("unknown");
    expect(provider.createInputs).toHaveLength(0);
    expect(provider.documents).toHaveLength(0);
  });

  it("FS final adotada na recuperação fica incógnita e não vira retryável", async () => {
    const issuingAt = new Date("2026-01-02T10:00:00Z");
    const prisma = fakeJobPrisma(
      {},
      { id: "j-adopted-fs", invoiceIssuingAt: issuingAt }
    );
    provider.documents.push({
      externalId: "doc-adopted-fs",
      idempotencyKey: "job:j-adopted-fs",
      kind: "FS",
      lines: [
        {
          description: "Ecrã",
          quantity: 1,
          taxName: "IVA",
          taxRateValue: 23,
          unitPriceNet: 104.878,
        },
      ],
      netTotal: 104.88,
      reference: "JOB-77",
      state: "final",
      taxTotal: 24.12,
    });
    const settleSpy = vi.spyOn(provider, "settleDocument");

    await expect(
      resettleJobIssuanceLock(prisma, {
        id: "j-adopted-fs",
        invoiceDocId: null,
        invoiceIssuingAt: issuingAt,
      })
    ).resolves.toBe("invoiced");

    expect(settleSpy).not.toHaveBeenCalled();
    const jobMock = (
      prisma as unknown as { job: { update: ReturnType<typeof vi.fn> } }
    ).job;
    const fullWrite = jobMock.update.mock.calls.find(
      (call) => call[0]?.data?.invoiceNumber !== undefined
    );
    expect(fullWrite?.[0]?.data).toMatchObject({
      invoiceSettlementOutcomeUnknown: true,
      invoiceSettlementPending: true,
    });
  });

  it("falha de rede na primeira leitura da ligação não é um resultado fiscal desconhecido", async () => {
    const prisma = fakeJobPrisma();
    const fetchConnection = vi
      .fn()
      .mockRejectedValueOnce(
        new ProviderError({ ambiguous: true, kind: "network" })
      );
    Object.assign(provider, { fetchConnection });

    const failure = (await issueInvoiceForJob(prisma, "j1", log).catch(
      (err: unknown) => err
    )) as { code: string; details: Record<string, unknown> };

    expect(failure).toMatchObject({
      code: "INVOICING_PROVIDER_FAILED",
      details: { ambiguous: false, kind: "network" },
    });
    expect(provider.createInputs).toHaveLength(0);
    expect(provider.finalizeCalls).toBe(0);
    expect(provider.documents).toHaveLength(0);
  });

  it("falha na revalidação pré-create da ligação não é um resultado fiscal desconhecido", async () => {
    const prisma = fakeJobPrisma();
    const connection = {
      account: "Empresa Demonstração",
      accountKey: "10",
      capabilities: {
        customers: true,
        modifiedSince: false,
        nativeIdempotency: false,
        sendEmail: false,
        stock: false,
      },
      provider: "moloni",
      status: "connected",
    } as const;
    const fetchConnection = vi
      .fn()
      .mockResolvedValueOnce(connection)
      .mockRejectedValueOnce(
        new ProviderError({ ambiguous: true, kind: "network" })
      );
    Object.assign(provider, { fetchConnection });

    const failure = (await issueInvoiceForJob(prisma, "j1", log).catch(
      (err: unknown) => err
    )) as { code: string; details: Record<string, unknown> };

    expect(failure).toMatchObject({
      code: "INVOICING_PROVIDER_FAILED",
      details: { ambiguous: false, kind: "network" },
    });
    expect(provider.createInputs).toHaveLength(0);
    expect(provider.finalizeCalls).toBe(0);
    expect(provider.documents).toHaveLength(0);
  });

  it("snapshot do pré-voo não atravessa uma empresa fiscal substituída", async () => {
    const prisma = fakeJobPrisma();
    const connection = {
      account: "Empresa Demonstração",
      capabilities: {
        customers: true,
        modifiedSince: false,
        nativeIdempotency: false,
        sendEmail: false,
        stock: false,
      },
      provider: "moloni",
      status: "connected",
    } as const;
    const fetchConnection = vi
      .fn()
      .mockResolvedValueOnce({ ...connection, accountKey: "10" })
      .mockResolvedValueOnce({ ...connection, accountKey: "11" });
    Object.assign(provider, { fetchConnection });

    await expect(issueInvoiceForJob(prisma, "j1", log)).rejects.toMatchObject({
      code: "INVOICING_NOT_CONFIGURED",
    });

    expect(provider.createInputs).toHaveLength(0);
    expect(provider.finalizeCalls).toBe(0);
    expect(provider.documents).toHaveLength(0);
  });

  it("serializa re-verificações sobrepostas do mesmo documento", async () => {
    const sale = saleFor({ id: "s-settle-lock", saleCode: "VND-SETTLE-LOCK" });
    Object.assign(sale, {
      invoiceDocId: "doc-settle-lock",
      invoiceDocType: "FS",
      invoiceSettlementPending: true,
    });
    const prisma = fakePrisma(sale);
    provider.documents.push({
      externalId: "doc-settle-lock",
      kind: "FS",
      reference: "VND-SETTLE-LOCK",
      state: "final",
    });
    let releaseFirstRead!: (document: ExternalDocument) => void;
    const firstRead = new Promise<ExternalDocument>((resolve) => {
      releaseFirstRead = resolve;
    });
    const getSpy = vi
      .spyOn(provider, "getDocument")
      .mockImplementationOnce(() => firstRead);
    const settleSpy = vi.spyOn(provider, "settleDocument");

    const first = recheckDocumentSettlement(prisma, "doc-settle-lock", "FS");
    const second = recheckDocumentSettlement(prisma, "doc-settle-lock", "FS");
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    expect(getSpy).toHaveBeenCalledTimes(1);
    releaseFirstRead({
      externalId: "doc-settle-lock",
      kind: "FS",
      reference: "VND-SETTLE-LOCK",
      state: "final",
    });
    await expect(first).resolves.toEqual({ settled: true });
    await expect(second).resolves.toEqual({ settled: true });
    expect(settleSpy).toHaveBeenCalledTimes(1);
  });

  it("não liquida se a empresa da ligação mudar antes da escrita", async () => {
    const sale = saleFor({
      id: "s-settle-config",
      saleCode: "VND-SETTLE-CONFIG",
    });
    Object.assign(sale, {
      invoiceDocId: "doc-settle-config",
      invoiceDocType: "FS",
      invoiceSettlementPending: true,
    });
    const prisma = fakePrisma(sale);
    provider.documents.push({
      externalId: "doc-settle-config",
      kind: "FS",
      reference: "VND-SETTLE-CONFIG",
      state: "final",
    });
    const connection = {
      account: "Empresa Demonstração",
      capabilities: {
        customers: true,
        modifiedSince: false,
        nativeIdempotency: false,
        sendEmail: false,
        stock: false,
      },
      provider: "moloni",
      status: "connected",
    } as const;
    const fetchConnection = vi
      .fn()
      .mockResolvedValueOnce({ ...connection, accountKey: "10" })
      .mockResolvedValueOnce({ ...connection, accountKey: "11" });
    Object.assign(provider, { fetchConnection });
    const settleSpy = vi.spyOn(provider, "settleDocument");

    await expect(
      recheckDocumentSettlement(prisma, "doc-settle-config", "FS")
    ).rejects.toMatchObject({ code: "INVOICING_NOT_CONFIGURED" });

    expect(settleSpy).not.toHaveBeenCalled();
    expect(sale.invoiceSettlementPending).toBe(true);
    expect(sale.invoiceSettlementOutcomeUnknown).toBe(false);
  });

  it("não liquida quando a intenção não apanha nenhuma linha pendente", async () => {
    const sale = saleFor({
      id: "s-settle-stale",
      saleCode: "VND-SETTLE-STALE",
    });
    Object.assign(sale, {
      invoiceDocId: "doc-settle-stale",
      invoiceDocType: "FS",
      invoiceSettlementPending: true,
    });
    const prisma = fakePrisma(sale);
    provider.documents.push({
      externalId: "doc-settle-stale",
      kind: "FS",
      reference: "VND-SETTLE-STALE",
      state: "final",
    });
    const staleDocument = {
      externalId: "doc-settle-stale",
      kind: "FS" as const,
      reference: "VND-SETTLE-STALE",
      state: "final",
    };
    const settleSpy = vi
      .spyOn(provider, "settleDocument")
      .mockImplementationOnce(async () => ({
        ...staleDocument,
        state: "settled",
      }));

    const first = recheckDocumentSettlement(prisma, "doc-settle-stale", "FS");
    const second = recheckDocumentSettlement(prisma, "doc-settle-stale", "FS");

    await expect(first).resolves.toEqual({ settled: true });
    await expect(second).resolves.toEqual({ settled: true });
    expect(settleSpy).toHaveBeenCalledTimes(1);
  });

  it("reconciliação de tipo antigo exige a referência local no documento do fornecedor", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-legacy-type", saleCode: "VND-LEGACY-TYPE" })
    );
    provider.documents.push({
      externalId: "doc-legacy",
      kind: "FS",
      reference: "VND-LEGACY-TYPE",
      state: "final",
    });

    await expect(
      verifyDocumentTypeForReconciliation(prisma, {
        docId: "doc-legacy",
        docType: "FS",
        reference: "VND-LEGACY-TYPE",
      })
    ).resolves.toBeUndefined();
    await expect(
      verifyDocumentTypeForReconciliation(prisma, {
        docId: "doc-legacy",
        docType: "FS",
        reference: "VND-OUTRA",
      })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("mantém discount na lista fechada de campos normalizados pela Cloud", async () => {
    provider.createValidationErrorOnce = new ProviderError({
      fields: [{ field: "discount", message: "desconto recusado" }],
      kind: "validation",
    });
    const prisma = fakePrisma(
      saleFor({ id: "s-field-discount", saleCode: "VND-FIELD-DISCOUNT" })
    );

    await expect(
      issueInvoiceForSale(prisma, "s-field-discount", log)
    ).rejects.toMatchObject({
      details: { fields: ["discount"] },
    });
  });

  it("usa o tax_id escolhido mesmo com nomes de imposto livres", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-normal", saleCode: "VND-NORMAL" })
    );

    await issueInvoiceForSale(prisma, "s-normal", log);

    expect(provider.createInputs[0]?.lines[0]?.taxExternalId).toBe("3967793");
  });

  it("Moloni sem imposto escolhido falha antes de criar o documento", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-no-tax", saleCode: "VND-NO-TAX" }),
      { invoicingTaxExternalId: null }
    );

    await expect(
      issueInvoiceForSale(prisma, "s-no-tax", log)
    ).rejects.toMatchObject({ code: "INVOICING_TAX_NOT_SELECTED" });
    expect(provider.createInputs).toHaveLength(0);
  });

  it("Moloni sem imposto escolhido recupera primeiro um documento da emissão interrompida", async () => {
    const prisma = fakeJobPrisma({ invoicingTaxExternalId: null });
    provider.documents.push({
      externalId: "doc-recovered",
      idempotencyKey: "job:j1",
      kind: "FR",
      lines: [
        {
          description: "Ecrã",
          quantity: 1,
          taxName: "IVA",
          taxRateValue: 23,
          unitPriceNet: 104.878,
        },
      ],
      netTotal: 104.88,
      reference: "JOB-77",
      state: "final",
      taxTotal: 24.12,
    });

    const issued = await issueInvoiceForJob(prisma, "j1", log);

    expect(issued.docId).toBe("doc-recovered");
    expect(provider.createInputs).toHaveLength(0);
  });

  it("Moloni sem imposto escolhido não finaliza um rascunho por reconciliar", async () => {
    const prisma = fakeJobPrisma({ invoicingTaxExternalId: null });
    provider.documents.push({
      externalId: "draft-unchecked",
      idempotencyKey: "job:j1",
      kind: "FR",
      reference: "JOB-77",
      state: "draft",
    });

    await expect(issueInvoiceForJob(prisma, "j1", log)).rejects.toMatchObject({
      code: "INVOICING_OUTCOME_UNKNOWN",
    });
    expect(provider.documents[0]?.state).toBe("draft");
    expect(provider.createInputs).toHaveLength(0);
  });

  it("pré-voo sem imposto e releitura com imposto nunca finaliza o rascunho", async () => {
    const prisma = fakeJobPrisma();
    provider.failCreateAmbiguousOnce = true;
    provider.emptyFirstLookupAfterCreateOnce = true;

    await expect(issueInvoiceForJob(prisma, "j1", log)).rejects.toMatchObject({
      code: "INVOICING_OUTCOME_UNKNOWN",
    });
    expect(provider.documents[0]?.state).toBe("draft");

    let retrySettingsReads = 0;
    const settingsMock = (
      prisma as unknown as {
        shopSettings: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).shopSettings.findUnique;
    settingsMock.mockImplementation(() => {
      retrySettingsReads += 1;
      return Promise.resolve({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted: "enc-cloud-token",
        invoicingEnabled: true,
        invoicingProvider: "memory",
        invoicingTaxExternalId: retrySettingsReads === 2 ? null : "3967793",
        invoicingTaxName: "IVA Normal",
      });
    });
    const finalizeCallsBefore = provider.finalizeCalls;

    await expect(issueInvoiceForJob(prisma, "j1", log)).rejects.toMatchObject({
      code: "INVOICING_OUTCOME_UNKNOWN",
    });

    // Snapshot único do imposto: leitura 1 = região/desconto; leitura 2 =
    // pré-voo/emissão. A leitura 3 é só a revalidação de enablement exigida
    // antes da escrita fiscal; se o imposto voltar a ser relido dessa
    // resposta, o rascunho é finalizado e este teste falha.
    expect(retrySettingsReads).toBe(3);
    expect(provider.finalizeCalls).toBe(finalizeCallsBefore);
    expect(provider.documents[0]?.state).toBe("draft");
    expect(provider.createInputs).toHaveLength(1);
  });

  it("replay de create sem reconciliação também não finaliza o rascunho", async () => {
    const prisma = fakeJobPrisma();
    const jobMock = (
      prisma as unknown as { job: { findUnique: ReturnType<typeof vi.fn> } }
    ).job.findUnique;
    jobMock.mockImplementation(async () => ({
      customer: {
        email: "ana@example.com",
        id: "c1",
        invoicingClientCode: null,
        name: "Ana",
        taxId: "123456789",
      },
      depositAmount: 0,
      id: "j-restart",
      invoiceDocId: null,
      jobCode: "JOB-RESTART",
      payments: [{ amount: 129, method: "CARD" }],
      status: "IN_PROGRESS",
    }));
    provider.documents.push({
      externalId: "draft-replay",
      idempotencyKey: "job:j-restart",
      kind: "FR",
      reference: "JOB-RESTART",
      state: "draft",
    });
    provider.replayExistingCreateOnce = true;

    let settingsReads = 0;
    const settingsMock = (
      prisma as unknown as {
        shopSettings: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).shopSettings.findUnique;
    settingsMock.mockImplementation(() => {
      settingsReads += 1;
      return Promise.resolve({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted: "enc-cloud-token",
        invoicingEnabled: true,
        invoicingProvider: "memory",
        invoicingTaxExternalId: settingsReads === 2 ? null : "3967793",
        invoicingTaxName: "IVA Normal",
      });
    });

    await expect(
      issueInvoiceForJob(prisma, "j-restart", log)
    ).rejects.toMatchObject({
      code: "INVOICING_OUTCOME_UNKNOWN",
    });

    expect(provider.finalizeCalls).toBe(0);
    expect(provider.documents).toHaveLength(1);
    expect(provider.documents[0]?.state).toBe("draft");
    // Com o snapshot do pré-voo a emissão continua sem imposto e entra na
    // recuperação estrita: encontra o rascunho existente e nem chega ao create.
    expect(provider.createInputs).toHaveLength(0);
  });

  it("a primeira fatura após mudar de serviço nunca envia código de cliente antigo", async () => {
    const sale = {
      ...saleFor({ id: "s-switch", saleCode: "VND-SWITCH" }),
      customer: {
        email: "ana@example.com",
        id: "c1",
        invoicingClientCode: "IX-OLD-CUSTOMER",
        name: "Ana",
        taxId: "123456789",
      },
    };
    const prisma = fakePrisma(sale);

    await issueInvoiceForSale(prisma, "s-switch", log);

    expect(provider.createInputs[0]?.customer?.code).not.toBe(
      "IX-OLD-CUSTOMER"
    );
    expect(provider.createInputs[0]?.customer?.code).toMatch(
      SWITCHED_CUSTOMER_CODE_PATTERN
    );
  });

  it("timeout na sincronização do cliente é definitivo e permite retry imediato", async () => {
    const sale = {
      ...saleFor({ id: "s-customer-timeout", saleCode: "VND-CUST-T" }),
      customer: {
        id: "c-1",
        invoicingClientCode: null,
        name: "Ana",
        taxId: "123456789",
      },
    };
    const prisma = fakePrisma(sale as never);
    provider.failFindCustomerOnce = true;

    const failure = (await issueInvoiceForSale(
      prisma,
      "s-customer-timeout",
      log
    ).catch((err: unknown) => err)) as {
      code: string;
      details: Record<string, unknown>;
    };
    expect(failure).toMatchObject({
      code: "INVOICING_PROVIDER_FAILED",
    });
    // Os details ficam só com a fase — diagnóstico do provider (upstream,
    // fields, status, kind) nunca sai para o cliente.
    expect(failure.details).toEqual({ phase: "customer_sync" });
    expect(provider.createInputs).toHaveLength(0);

    const issued = await issueInvoiceForSale(prisma, "s-customer-timeout", log);

    expect(issued).toMatchObject({ docId: "doc-1", docType: "FR" });
    expect(provider.createInputs).toHaveLength(1);
  });

  it("falha não-ambígua na sincronização do cliente também expõe só a fase", async () => {
    const sale = {
      ...saleFor({ id: "s-customer-422", saleCode: "VND-CUST-422" }),
      customer: {
        id: "c-1",
        invoicingClientCode: null,
        name: "Ana",
        taxId: "123456789",
      },
    };
    const prisma = fakePrisma(sale as never);
    provider.failFindCustomerNonAmbiguousOnce = true;

    const failure = (await issueInvoiceForSale(
      prisma,
      "s-customer-422",
      log
    ).catch((err: unknown) => err)) as {
      code: string;
      details: Record<string, unknown>;
    };
    expect(failure).toMatchObject({ code: "INVOICING_PROVIDER_FAILED" });
    expect(failure.details).toEqual({ phase: "customer_sync" });
    expect(provider.createInputs).toHaveLength(0);
  });

  it("recuperação + timeout na sincronização do cliente → OUTCOME_UNKNOWN sem conteúdo do fornecedor", async () => {
    const sale = {
      ...saleFor({ id: "s-recover-sync", saleCode: "VND-RECOVER-SYNC" }),
      customer: {
        id: "c-1",
        invoicingClientCode: null,
        name: "Ana",
        taxId: "123456789",
      },
    };
    const prisma = fakePrisma(sale as never);

    // 1.ª tentativa: o create falha de forma ambígua e a recuperação não
    // encontra documento — o resultado fica desconhecido e a emissão em
    // recuperação.
    provider.recoveryEmptyOnce = true;
    const first = (await issueInvoiceForSale(
      prisma,
      "s-recover-sync",
      log
    ).catch((err: unknown) => err)) as { code: string };
    expect(first.code).toBe("INVOICING_OUTCOME_UNKNOWN");

    // Retry da recuperação: a sincronização do cliente falha antes de
    // qualquer leitura/create — como já há uma emissão em recuperação, o
    // resultado continua desconhecido (como no main) e os details não
    // trazem conteúdo do fornecedor.
    provider.failFindCustomerOnce = true;
    const second = (await issueInvoiceForSale(
      prisma,
      "s-recover-sync",
      log
    ).catch((err: unknown) => err)) as {
      code: string;
      details: Record<string, unknown>;
    };
    expect(second.code).toBe("INVOICING_OUTCOME_UNKNOWN");
    expect(second.details).toEqual({ phase: "customer_sync" });
  });

  it("rascunho encontrado + timeout na sincronização → OUTCOME_UNKNOWN e emissão bloqueada", async () => {
    // Rascunho pendente desta emissão no fornecedor, com as mesmas linhas
    // da reparação (SRV-REPARACAO 129 € c/ IVA23 → 104.8780 líquido).
    provider.documents.push({
      externalId: "draft-1",
      idempotencyKey: "job:j1",
      kind: "FR",
      lines: [
        {
          description: "Ecrã",
          itemCode: "OOS-SERVICO",
          quantity: 1,
          taxName: "IVA",
          taxRateValue: 23,
          unitPriceNet: 104.878,
        },
      ],
      netTotal: 104.88,
      reference: "JOB-77",
      state: "draft",
      taxTotal: 24.12,
    });
    const prisma = fakeJobPrisma();
    provider.failFindCustomerOnce = true;

    const failure = (await issueInvoiceForJob(prisma, "j1", log).catch(
      (err: unknown) => err
    )) as { code: string; details: Record<string, unknown> };
    expect(failure.code).toBe("INVOICING_OUTCOME_UNKNOWN");
    expect(failure.details).toEqual({ phase: "customer_sync" });
    expect(provider.createInputs).toHaveLength(0);

    // A emissão fica bloqueada para recuperação: a tentativa seguinte é
    // tratada como retry de recuperação e adota o rascunho sem novo create.
    const issued = await issueInvoiceForJob(prisma, "j1", log);
    expect(provider.createInputs).toHaveLength(0);
    expect(issued).toMatchObject({ docId: "draft-1" });
  });

  it("retry de recuperação não finaliza um rascunho com preço divergente", async () => {
    provider.documents.push({
      externalId: "draft-mismatch-retry",
      idempotencyKey: "job:j1",
      kind: "FR",
      lines: [
        {
          description: "Ecrã",
          itemCode: "OOS-SERVICO",
          quantity: 1,
          taxName: "IVA",
          taxRateValue: 23,
          unitPriceNet: 104.878,
        },
      ],
      netTotal: 104.88,
      reference: "JOB-77",
      state: "draft",
      taxTotal: 24.12,
    });
    const prisma = fakeJobPrisma();
    provider.failFindCustomerOnce = true;

    await expect(issueInvoiceForJob(prisma, "j1", log)).rejects.toMatchObject({
      code: "INVOICING_OUTCOME_UNKNOWN",
    });
    expect(provider.createInputs).toHaveLength(0);

    const draft = provider.documents[0];
    if (!draft) {
      throw new Error("draft em falta no fornecedor falso");
    }
    draft.lines = [
      {
        description: "Ecrã",
        itemCode: "OOS-SERVICO",
        quantity: 1,
        taxName: "IVA",
        taxRateValue: 23,
        unitPriceNet: 100,
      },
    ];
    draft.netTotal = 100;
    draft.taxTotal = 23;
    // O pré-voo falha esta leitura uma vez; o retry de recuperação encontra o
    // mesmo rascunho logo a seguir e tem de o validar antes de qualquer finalize.
    provider.recoveryEmptyOnce = true;

    await expect(issueInvoiceForJob(prisma, "j1", log)).rejects.toMatchObject({
      code: "INVOICING_OUTCOME_UNKNOWN",
    });

    expect(provider.finalizeCalls).toBe(0);
    expect(provider.createInputs).toHaveLength(0);
    expect(provider.documents[0]?.state).toBe("draft");
  });

  it("rejeita uma segunda emissão simultânea sem chamar outra vez o fornecedor", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-concurrent", saleCode: "VND-CONCURRENT" })
    );

    const [first, second] = await Promise.allSettled([
      issueInvoiceForSale(prisma, "s-concurrent", log),
      issueInvoiceForSale(prisma, "s-concurrent", log),
    ]);
    const outcomes = [first, second];

    expect(
      outcomes.filter((result) => result.status === "fulfilled")
    ).toHaveLength(1);
    expect(
      outcomes.filter((result) => result.status === "rejected")
    ).toHaveLength(1);
    const rejected = outcomes.find((result) => result.status === "rejected");
    expect(rejected?.reason).toMatchObject({ code: "ALREADY_INVOICED" });
    expect(provider.createInputs).toHaveLength(1);
  });

  it("recupera uma emissão ambígua pela referência sem repetir o create", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-recover", saleCode: "VND-RECOVER-1" })
    );

    const issued = await issueInvoiceForSale(prisma, "s-recover", log);

    expect(provider.createInputs).toHaveLength(1);
    expect(provider.findReferences).toEqual(["VND-RECOVER-1"]);
    expect(issued).toMatchObject({
      docId: "doc-1",
      docType: "FS",
      number: "FS 2026/doc-1",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("na adoção usa o par completo da listagem quando a releitura só tem metade", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-mixed-totals", saleCode: "VND-RECOVER-MIXED" })
    );
    provider.findDocumentPatch = { netTotal: 100, taxTotal: 23 };
    provider.getDocumentPatch = { netTotal: 50, taxTotal: undefined };

    const issued = await issueInvoiceForSale(prisma, "s-mixed-totals", log);

    expect(issued.taxRate).toBe(23);
  });

  it("na adoção usa os totais da resposta completa mais recente", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-newest-totals", saleCode: "VND-RECOVER-NEWEST" })
    );
    provider.findDocumentPatch = { netTotal: 100, taxTotal: 6 };
    provider.finalizeDocumentPatch = { netTotal: 100, taxTotal: 12 };
    provider.getDocumentPatch = { netTotal: 100, taxTotal: 23 };

    const issued = await issueInvoiceForSale(prisma, "s-newest-totals", log);

    expect(issued.taxRate).toBe(23);
  });

  it("o hold de 10 minutos não impede o retry de recuperação por referência", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-retry", saleCode: "VND-RECOVER-RETRY" })
    );
    provider.recoveryEmptyOnce = true;

    await expect(
      issueInvoiceForSale(prisma, "s-retry", log)
    ).rejects.toMatchObject({ code: "INVOICING_OUTCOME_UNKNOWN" });
    expect(provider.createInputs).toHaveLength(1);

    const issued = await issueInvoiceForSale(prisma, "s-retry", log);

    expect(provider.createInputs).toHaveLength(1);
    expect(provider.findReferences).toEqual([
      "VND-RECOVER-RETRY",
      "VND-RECOVER-RETRY",
      "VND-RECOVER-RETRY",
    ]);
    expect(issued).toMatchObject({ docId: "doc-1", docType: "FS" });
  });

  it("recupera uma FS ambígua mesmo quando o cliente ganha NIF antes do retry", async () => {
    const sale = saleFor({ id: "s-kind", saleCode: "VND-RECOVER-KIND" }) as {
      customer: unknown;
    };
    const prisma = fakePrisma(sale as never);
    provider.recoveryEmptyOnce = true;

    await expect(
      issueInvoiceForSale(prisma, "s-kind", log)
    ).rejects.toMatchObject({ code: "INVOICING_OUTCOME_UNKNOWN" });
    expect(provider.createInputs[0]).toMatchObject({ kind: "FS" });

    sale.customer = {
      email: "ana@example.com",
      id: "c-kind",
      name: "Ana",
      taxId: "123456789",
    };
    const issued = await issueInvoiceForSale(prisma, "s-kind", log);

    expect(provider.createInputs).toHaveLength(1);
    expect(provider.findReferences).toEqual([
      "VND-RECOVER-KIND",
      "VND-RECOVER-KIND",
      "VND-RECOVER-KIND",
    ]);
    expect(issued).toMatchObject({ docId: "doc-1", docType: "FS" });
  });

  it("uma falha definitiva no retry mantém a recuperação pendente", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-retry-definite", saleCode: "VND-RECOVER-DEFINITE" })
    );
    provider.recoveryEmptyOnce = true;

    await expect(
      issueInvoiceForSale(prisma, "s-retry-definite", log)
    ).rejects.toMatchObject({ code: "INVOICING_OUTCOME_UNKNOWN" });
    expect(provider.createInputs).toHaveLength(1);

    provider.failTaxesOnce = true;
    await expect(
      issueInvoiceForSale(prisma, "s-retry-definite", log)
    ).rejects.toMatchObject({ code: "INVOICING_PROVIDER_FAILED" });
    expect(provider.createInputs).toHaveLength(1);

    const issued = await issueInvoiceForSale(prisma, "s-retry-definite", log);

    expect(provider.createInputs).toHaveLength(1);
    expect(provider.findReferences).toEqual([
      "VND-RECOVER-DEFINITE",
      "VND-RECOVER-DEFINITE",
      "VND-RECOVER-DEFINITE",
    ]);
    expect(issued).toMatchObject({ docId: "doc-1", docType: "FS" });
  });

  it("envia email preservando o receiver do fornecedor", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-email", saleCode: "VND-EMAIL" })
    );
    provider.sendEmailCapability = true;
    mocks.emailConfigured = false;

    await sendDocumentEmail(prisma, {
      docId: "doc-1",
      docType: "FS",
      email: "cliente@example.com",
      name: "Cliente",
    });

    expect(provider.emailInputs).toEqual([
      { docId: "doc-1", email: "cliente@example.com", receiverOk: true },
    ]);
  });

  it("com sendEmail:false nunca chama o email do fornecedor e usa o email da loja", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-email-local", saleCode: "VND-EMAIL-LOCAL" })
    );
    provider.sendEmailCapability = false;
    mocks.emailConfigured = true;
    mocks.sendEmail.mockResolvedValue(undefined);

    await sendDocumentEmail(prisma, {
      docId: "doc-1",
      docType: "FS",
      email: "cliente@example.com",
      name: "Cliente",
    });

    expect(provider.emailInputs).toEqual([]);
    expect(mocks.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          { content: expect.any(Buffer), filename: "documento.pdf" },
        ],
        to: "cliente@example.com",
      })
    );
  });

  it("com sendEmail:false e sem email da loja falha sem chamar o fornecedor", async () => {
    const prisma = fakePrisma(
      saleFor({ id: "s-email-off", saleCode: "VND-EMAIL-OFF" })
    );
    provider.sendEmailCapability = false;
    mocks.emailConfigured = false;

    await expect(
      sendDocumentEmail(prisma, {
        docId: "doc-1",
        docType: "FS",
        email: "cliente@example.com",
        name: "Cliente",
      })
    ).rejects.toMatchObject({ code: "EMAIL_NOT_CONFIGURED" });

    expect(provider.emailInputs).toEqual([]);
  });
});

describe("recuperação de rascunho Moloni", () => {
  interface MutableJobPrisma {
    job: {
      findUnique: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
    };
    jobPart: { findMany: ReturnType<typeof vi.fn> };
    jobRepair: { findMany: ReturnType<typeof vi.fn> };
  }

  function prismaT1(
    paidAmount = 90,
    taxId: string | null = "999999990",
    settingsPatch: Record<string, unknown> = {},
    jobId = "j1"
  ) {
    const prisma = fakeJobPrisma(settingsPatch) as unknown as MutableJobPrisma;
    prisma.job.findUnique.mockResolvedValue({
      customer: {
        email: "cliente@example.test",
        id: "c1",
        invoicingClientCode: null,
        name: "Cliente de teste",
        taxId,
      },
      depositAmount: 0,
      id: jobId,
      invoiceDocId: null,
      jobCode: "JOB-77",
      payments: [{ amount: paidAmount, method: "CARD" }],
      status: "IN_PROGRESS",
    });
    prisma.jobRepair.findMany.mockResolvedValue([
      {
        itemCode: "SRV-TESTE",
        price: 60,
        repairName: "Serviço de teste",
      },
    ]);
    prisma.jobPart.findMany.mockResolvedValue([
      {
        itemCode: "PRT-TESTE",
        partName: "Artigo de teste",
        quantity: 1,
        taxExemptionReason: null,
        totalCost: 40,
        tradeInId: null,
        unitPrice: 40,
      },
    ]);
    return prisma;
  }

  function draftT1(
    overrides: Partial<ExternalDocument> = {}
  ): ExternalDocument {
    // Forma real normalizada pela Cloud: preço antes do desconto, sem campo
    // `discount`; o imposto vem pelo valor numérico mesmo quando o nome difere.
    const line = {
      quantity: 1,
      taxName: "IVA",
      taxRateValue: 23,
    };
    return {
      externalId: "draft-moloni-t1",
      idempotencyKey: "job:j1",
      kind: "FR",
      lines: [
        {
          ...line,
          description: "Serviço de teste",
          itemCode: "OOS-SERVICO",
          unitPriceNet: 48.7805,
        },
        {
          ...line,
          description: "Artigo de teste",
          itemCode: "OOS-ARTIGO",
          unitPriceNet: 32.5203,
        },
      ],
      netTotal: 73.17,
      reference: "JOB-77",
      state: "draft",
      taxTotal: 16.83,
      ...overrides,
    };
  }

  function warnWithReason(reason: string) {
    const warn = (log as unknown as { warn: ReturnType<typeof vi.fn> }).warn;
    return warn.mock.calls.some((call) => {
      const meta = call[0] as unknown;
      return (
        typeof meta === "object" &&
        meta !== null &&
        (meta as Record<string, unknown>).reason === reason
      );
    });
  }

  it("artigos genéricos, descrição/IVA/desconto por linha iguais → adota e finaliza sem create/discard", async () => {
    provider.documents.push(draftT1());
    const prisma = prismaT1();
    const discardSpy = vi.spyOn(provider, "discardDraftDocument");

    const issued = await issueInvoiceForJob(prisma as never, "j1", log, {
      discount: { value: 10, valueType: "percentage" },
    });

    expect(issued.docId).toBe("draft-moloni-t1");
    expect(provider.createInputs).toHaveLength(0);
    expect(provider.finalizeCalls).toBe(1);
    expect(discardSpy).not.toHaveBeenCalled();
  });

  it("releitura de documento final recupera o desconto efetivo pelos totais", async () => {
    provider.documents.push(draftT1({ state: "final" }));
    const prisma = prismaT1(90, "999999990", {
      invoicingTaxExternalId: null,
    });

    const issued = await issueInvoiceForJob(prisma as never, "j1", log, {
      discount: { value: 10, valueType: "percentage" },
    });

    expect(issued).toMatchObject({
      adoptedDiscount: { value: 10, valueType: "absolute" },
      docId: "draft-moloni-t1",
    });
    expect(provider.createInputs).toHaveLength(0);
    expect(prisma.job.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ invoiceDiscountCents: 1000 }),
      })
    );
  });

  it("FS adotada de rascunho equivalente também é liquidada", async () => {
    provider.documents.push(draftT1({ kind: "FS" }));
    // O cliente ganhou NIF depois do rascunho FS: a adoção tem de usar a
    // coleção FS encontrada no pré-voo, não o tipo FR calculado agora.
    const prisma = prismaT1(90);

    const issued = await issueInvoiceForJob(prisma as never, "j1", log, {
      discount: { value: 10, valueType: "percentage" },
    });

    expect(issued).toMatchObject({
      docId: "draft-moloni-t1",
      docType: "FS",
      settled: true,
    });
    expect(provider.createInputs).toHaveLength(0);
    expect(provider.finalizeCalls).toBe(1);
    expect(
      provider.documents.find((doc) => doc.externalId === "draft-moloni-t1")
        ?.state
    ).toBe("settled");
  });

  it("desativação antes da finalização da adoção bloqueia a escrita", async () => {
    provider.documents.push(draftT1({ idempotencyKey: "job:j-disable-adopt" }));
    const prisma = prismaT1(90, "999999990", {}, "j-disable-adopt");
    let settingsReads = 0;
    const settingsMock = (
      prisma as unknown as {
        shopSettings: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).shopSettings.findUnique;
    settingsMock.mockImplementation(() => {
      settingsReads += 1;
      return Promise.resolve({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted: "enc-cloud-token",
        invoicingEnabled: settingsReads <= 3,
        invoicingProvider: "memory",
        invoicingTaxExternalId: "3967793",
        invoicingTaxName: "IVA Normal",
      });
    });

    await expect(
      issueInvoiceForJob(prisma as never, "j-disable-adopt", log, {
        discount: { value: 10, valueType: "percentage" },
      })
    ).rejects.toMatchObject({ code: "INVOICING_OUTCOME_UNKNOWN" });

    expect(provider.finalizeCalls).toBe(0);
    expect(provider.createInputs).toHaveLength(0);
  });

  it("FS adotada já final não recebe uma segunda liquidação", async () => {
    const prisma = prismaT1(90, null, {}, "j-final-adopt");
    provider.failCreateAmbiguousOnce = true;
    provider.recoveryEmptyOnce = true;

    await expect(
      issueInvoiceForJob(prisma as never, "j-final-adopt", log, {
        discount: { value: 10, valueType: "percentage" },
      })
    ).rejects.toMatchObject({ code: "INVOICING_OUTCOME_UNKNOWN" });
    const created = provider.documents[0];
    if (!created) {
      throw new Error("documento da primeira tentativa em falta");
    }
    created.lines = draftT1().lines;
    created.netTotal = 73.17;
    created.state = "final";
    created.taxTotal = 16.83;
    const settleSpy = vi.spyOn(provider, "settleDocument");
    const finalizeCallsBeforeRetry = provider.finalizeCalls;

    const issued = await issueInvoiceForJob(
      prisma as never,
      "j-final-adopt",
      log,
      {
        discount: { value: 10, valueType: "percentage" },
      }
    );

    expect(issued).toMatchObject({
      docId: created.externalId,
      docType: "FS",
      settled: false,
      settlementOutcomeUnknown: true,
    });
    expect(provider.finalizeCalls).toBe(finalizeCallsBeforeRetry);
    expect(settleSpy).not.toHaveBeenCalled();
    expect(created.state).toBe("final");
  });

  it("preço diferente numa linha → descarta com reason lines", async () => {
    const draft = draftT1();
    const [firstLine, secondLine] = draft.lines ?? [];
    if (!(firstLine && secondLine)) {
      throw new Error("draft de teste sem linhas");
    }
    draft.lines = [{ ...firstLine, unitPriceNet: 48 }, secondLine];
    provider.documents.push(draft);
    const prisma = prismaT1();

    await issueInvoiceForJob(prisma as never, "j1", log, {
      discount: { value: 10, valueType: "percentage" },
    });

    expect(warnWithReason("lines")).toBe(true);
    expect(provider.createInputs).toHaveLength(1);
  });

  it("desativação depois da leitura do rascunho impede o discard", async () => {
    const jobId = "j-disable-discard";
    const draft = draftT1({ idempotencyKey: `job:${jobId}` });
    const [firstLine, secondLine] = draft.lines ?? [];
    if (!(firstLine && secondLine)) {
      throw new Error("draft de teste sem linhas");
    }
    draft.lines = [{ ...firstLine, unitPriceNet: 48 }, secondLine];
    provider.documents.push(draft);
    const prisma = prismaT1(90, "999999990", {}, jobId);
    const settingsStore = (
      prisma as unknown as {
        shopSettings: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).shopSettings;
    let invoicingEnabled = true;
    settingsStore.findUnique.mockImplementation(() =>
      Promise.resolve({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted: "enc-cloud-token",
        invoicingEnabled,
        invoicingProvider: "memory",
        invoicingTaxExternalId: "3967793",
        invoicingTaxName: "IVA Normal",
      })
    );
    const getDocument = provider.getDocument.bind(provider);
    vi.spyOn(provider, "getDocument").mockImplementationOnce(
      async (docId, kind) => {
        const document = await getDocument(docId, kind);
        invoicingEnabled = false;
        return document;
      }
    );
    const discardSpy = vi.spyOn(provider, "discardDraftDocument");

    await expect(
      issueInvoiceForJob(prisma as never, jobId, log, {
        discount: { value: 10, valueType: "percentage" },
      })
    ).rejects.toMatchObject({ code: "INVOICING_OUTCOME_UNKNOWN" });

    expect(discardSpy).not.toHaveBeenCalled();
    expect(provider.createInputs).toHaveLength(0);
  });

  it("recovery encontra rascunho sem o desconto pedido → não finaliza nem cria", async () => {
    const jobId = "j-recovery-discount";
    provider.documents.push(draftT1({ idempotencyKey: `job:${jobId}` }));
    const prisma = prismaT1(90, "999999990", {}, jobId);
    provider.failFindCustomerOnce = true;
    const options = {
      discount: { value: 10, valueType: "percentage" as const },
    };

    await expect(
      issueInvoiceForJob(prisma as never, jobId, log, options)
    ).rejects.toMatchObject({ code: "INVOICING_OUTCOME_UNKNOWN" });

    const draft = provider.documents[0];
    if (!draft) {
      throw new Error("draft em falta no fornecedor falso");
    }
    draft.netTotal = 81.3;
    draft.taxTotal = 18.7;
    provider.recoveryEmptyOnce = true;

    await expect(
      issueInvoiceForJob(prisma as never, jobId, log, options)
    ).rejects.toMatchObject({ code: "INVOICING_OUTCOME_UNKNOWN" });

    expect(provider.finalizeCalls).toBe(0);
    expect(provider.createInputs).toHaveLength(0);
    expect(provider.documents[0]?.state).toBe("draft");
    expect(warnWithReason("discount")).toBe(true);
  });

  it("desconto da reparação mudado → descarta com reason discount", async () => {
    provider.documents.push(draftT1());
    const prisma = prismaT1(100);

    await issueInvoiceForJob(prisma as never, "j1", log, {
      discount: { value: 0, valueType: "percentage" },
    });

    expect(warnWithReason("discount")).toBe(true);
    expect(provider.createInputs).toHaveLength(1);
  });
});
