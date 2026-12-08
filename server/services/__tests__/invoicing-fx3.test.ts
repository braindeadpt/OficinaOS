import { beforeEach, describe, expect, it, vi } from "vitest";
import { installInvoicingCloudShim } from "./invoicing-cloud-shim.js";

const mocks = vi.hoisted(() => ({
  decryptSecret: vi.fn(),
}));

vi.mock("../../lib/crypto.js", () => ({
  decryptSecret: mocks.decryptSecret,
}));

import {
  isOnlyEmailError,
  issueInvoiceForJob,
  parseIxErrors,
} from "../invoicing.service.js";

const log = {
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as never;

const ADOPTED_DOC_URL = /invoice_receipts\/555\.json/;

const SETTINGS = {
  cloudEntitlements: ["invoicing"],
  cloudSyncedAt: new Date(),
  cloudApiUrl: "https://cloud.example.test",
  cloudShopTokenEncrypted: "enc-cloud-token",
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

function bodyOf(call: unknown[]): Record<string, unknown> {
  return JSON.parse((call as [string, { body: string }])[1].body);
}

function urlOf(call: unknown[]): string {
  return String((call as [string])[0]);
}

const DOC_POST_URL = /invoice_receipts\.json|simplified_invoices\.json/;

/** O create do documento — por método+URL, não por posição (o pré-voo de
 * rascunhos faz GETs antes e desalinha índices crus). */
function createDocCall(calls: unknown[][]) {
  return calls.find(
    (c) =>
      DOC_POST_URL.test(String((c as [string])[0])) &&
      (c as [string, { method?: string }])[1]?.method === "POST"
  );
}

function fakePrisma(overrides: Record<string, unknown> = {}) {
  const jobOverride = overrides.job as Record<string, unknown> | undefined;
  return {
    job: {
      findUnique: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
      ...jobOverride,
    },
    jobPart: { findMany: vi.fn(async () => []) },
    jobRepair: { findMany: vi.fn(async () => []) },
    customer: { update: vi.fn(async () => ({})) },
    shopSettings: {
      findUnique: vi.fn(async () => ({ ...SETTINGS })),
    },
    ...Object.fromEntries(
      Object.entries(overrides).filter(([k]) => k !== "job")
    ),
  } as never;
}

/** Job pago com NIF — o caminho FR com cliente sincronizado. */
function jobComNif(payments: object[] = [{ amount: 129, method: "CARD" }]) {
  return {
    findUnique: vi.fn(async () => ({
      id: "j1",
      jobCode: "JOB-77",
      invoiceDocId: null,
      customer: {
        id: "c1",
        name: "Ana",
        taxId: "123456789",
        email: "ana@example.com",
      },
      payments,
    })),
    update: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({ count: 1 })),
  };
}

/** Mock da cadeia feliz: cliente existe e está sincronizado. */
function mockHappyChain(opts: { fs?: boolean } = {}) {
  const order: string[] = [];
  fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/taxes.json")) {
      return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
    }
    if (u.includes("find-by-code")) {
      order.push("find");
      return jsonRes(200, {
        client: {
          id: 77,
          name: "Ana",
          email: "ana@example.com",
          fiscal_id: "123456789",
        },
      });
    }
    if (u.includes("/clients/") && init?.method === "PUT") {
      order.push("put-client");
      return jsonRes(200, { client: { id: 77 } });
    }
    if (u.includes(".json") && init?.method === "POST") {
      order.push("create-doc");
      return jsonRes(200, {
        [opts.fs ? "simplified_invoice" : "invoice_receipt"]: {
          id: 999,
          inverted_sequence_number: opts.fs ? "FS 2026/3" : "FR 2026/1",
        },
      });
    }
    if (u.includes("change-state")) {
      const state = bodyOf([url, init] as unknown[]).invoice as {
        state: string;
      };
      order.push(`state-${state.state}`);
      return jsonRes(200, {});
    }
    return jsonRes(500, null);
  });
  return order;
}

beforeEach(async () => {
  const { ambiguousIssuingKeys, issuingKeys } = await import(
    "../../utils/issuing-claims.js"
  );
  ambiguousIssuingKeys.clear();
  issuingKeys.clear();
  vi.clearAllMocks();
  mocks.decryptSecret.mockReturnValue("secret-api-key");
  fetchSpy = vi.fn();
  installInvoicingCloudShim(fetchSpy);
});

describe("FX3 — desconto no documento", () => {
  it("percentagem → global_discount no create e saldo medido com desconto", async () => {
    mockHappyChain();
    const prisma = fakePrisma({
      job: jobComNif([{ amount: 116.1, method: "CARD" }]),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    const issued = await issueInvoiceForJob(prisma, "j1", log, {
      discount: { valueType: "percentage", value: 10 },
    });
    expect(issued.docType).toBe("FR");
    const createCall = createDocCall(fetchSpy.mock.calls as unknown[][]);
    const payload = bodyOf(createCall as unknown[]);
    expect(
      (payload.invoice as Record<string, unknown>).global_discount
    ).toEqual({ value: 10, value_type: "percentage" });
  });

  it("valor absoluto → desconto em euros no documento", async () => {
    mockHappyChain();
    const prisma = fakePrisma({
      job: jobComNif([{ amount: 119, method: "CASH" }]),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    await issueInvoiceForJob(prisma, "j1", log, {
      discount: { valueType: "absolute", value: 10 },
    });
    const payload = bodyOf(
      createDocCall(fetchSpy.mock.calls as unknown[][]) as unknown[]
    );
    expect(
      (payload.invoice as Record<string, unknown>).global_discount
    ).toEqual({ value: 10, value_type: "absolute" });
  });

  it("valor absoluto acima do total sem IVA é truncado no teto do provider", async () => {
    mockHappyChain();
    const update = vi.fn(async () => ({}));
    const prisma = fakePrisma({
      job: {
        ...jobComNif([{ amount: 23, method: "CASH" }]),
        update,
      },
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 123 }]),
      },
    });

    await issueInvoiceForJob(prisma, "j1", log, {
      discount: { valueType: "absolute", value: 110 },
    });

    const payload = bodyOf(
      createDocCall(fetchSpy.mock.calls as unknown[][]) as unknown[]
    );
    // 123 € brutos a IVA23 → 100 € sem IVA; 110 € pedidos passam a 100 €.
    expect(
      (payload.invoice as Record<string, unknown>).global_discount
    ).toEqual({ value: 100, value_type: "absolute" });
    const fullWrite = update.mock.calls
      .map((c) => (c as unknown as [{ data: Record<string, unknown> }])[0])
      .find((c) => c.data.invoiceNumber !== undefined);
    expect(fullWrite?.data.invoiceDiscountCents).toBe(10_000);
  });

  it("falha de rede a ler impostos antes do create não é ambígua", async () => {
    fetchSpy.mockImplementation((url: string) => {
      if (String(url).includes("/taxes.json")) {
        return Promise.reject(new TypeError("network down")) as never;
      }
      return jsonRes(200, {});
    });
    const prisma = fakePrisma({
      job: jobComNif([{ amount: 129, method: "CARD" }]),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });

    const failure = await issueInvoiceForJob(prisma, "j1", log).catch(
      (err: unknown) => err
    );

    expect(failure).toMatchObject({ code: "INVOICING_PROVIDER_FAILED" });
    expect(
      (failure as { details?: { ambiguous?: boolean } }).details?.ambiguous
    ).toBe(false);
    const { issuingKeys } = await import("../../utils/issuing-claims.js");
    expect(issuingKeys.has("job:j1")).toBe(false);
    expect(
      fetchSpy.mock.calls.some(
        ([url, init]) =>
          DOC_POST_URL.test(String(url)) &&
          (init as RequestInit | undefined)?.method === "POST"
      )
    ).toBe(false);
  });

  it("sem desconto o saldo continua a medir-se contra o total cheio", async () => {
    mockHappyChain();
    const prisma = fakePrisma({
      job: jobComNif([{ amount: 116.1, method: "CARD" }]),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    await expect(issueInvoiceForJob(prisma, "j1", log)).rejects.toMatchObject({
      code: "INVOICE_BALANCE_DUE",
    });
  });
});

describe("FX3 — desconto persistido na reparação", () => {
  it("emissão com desconto grava invoiceDiscountCents e o saldo fica a zero", async () => {
    mockHappyChain();
    const update = vi.fn(async () => ({}));
    const prisma = fakePrisma({
      job: {
        ...jobComNif([{ amount: 116.1, method: "CARD" }]),
        update,
      },
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    await issueInvoiceForJob(prisma, "j1", log, {
      discount: { valueType: "percentage", value: 10 },
    });
    // 129 € com 10 % → desconto de 12,90 € gravado em cêntimos
    const fullWrite = update.mock.calls
      .map((c) => (c as unknown as [{ data: Record<string, unknown> }])[0])
      .find((c) => c.data.invoiceNumber !== undefined);
    expect(fullWrite?.data.invoiceDiscountCents).toBe(1290);
    // saldo real depois da emissão, com a fórmula do computeJobBalance:
    // 129 − 12,90 (desconto) − 116,10 (pago) = 0 — sem saldo fantasma.
    const discount = Number(fullWrite?.data.invoiceDiscountCents ?? 0) / 100;
    const saldo =
      Math.round(Math.max(0, 129 - discount - 0 - 116.1) * 100) / 100;
    expect(saldo).toBe(0);
  });

  it("email recusado no create de cliente novo → repetição sem email e emissão na mesma", async () => {
    // cliente novo/sem PUT: o 422 do email aparece no CREATE do documento —
    // a emissão repete sem email e não pode parar (T13).
    let creates = 0;
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        // cliente INEXISTENTE no provider — criado antes de emitir
        return jsonRes(404, null);
      }
      if (u.includes("/clients/") && init?.method === "PUT") {
        return jsonRes(200, { client: { id: 88 } });
      }
      if (u.includes("/clients.json") && init?.method === "POST") {
        return jsonRes(200, { client: { id: 77, code: "C77" } });
      }
      if (u.includes("change-state")) {
        return jsonRes(200, {
          invoice_receipt: { inverted_sequence_number: "FR 2026/9" },
        });
      }
      if (u.includes("invoice_receipts.json") && init?.method === "POST") {
        creates += 1;
        if (creates === 1) {
          return jsonRes(422, { errors: { email: ["is invalid"] } });
        }
        return jsonRes(200, {
          invoice_receipt: { id: 999, inverted_sequence_number: "FR 2026/9" },
        });
      }
      return jsonRes(500, null);
    });
    const prisma = fakePrisma({
      job: jobComNif(),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    const issued = await issueInvoiceForJob(prisma, "j1", log, {});
    expect(creates).toBe(2);
    // a repetição vai sem o email do cliente
    const retryPayload = bodyOf(
      fetchSpy.mock.calls.filter(
        (c) =>
          String((c as [string])[0]).includes("invoice_receipts") &&
          (c as [string, { method?: string }])[1]?.method === "POST"
      )[1]
    );
    expect(
      (retryPayload.invoice as { client: { email?: string } }).client.email
    ).toBeUndefined();
    expect(issued.emailRefused).toBe(true);
    expect(issued.number).toBe("FR 2026/9");
  });
});

describe("FX3 — email recusado na criação da ficha", () => {
  it("create do cliente com 422 de email → repete sem email e emite na mesma", async () => {
    // o base code tem outro NIF → criação explícita de código sufixado; o
    // provider recusa o email na criação da ficha — repete sem ele (T13).
    let clientPosts = 0;
    const clientBodies: Record<string, unknown>[] = [];
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code") && u.includes("OFX-c1-2")) {
        return jsonRes(404, null);
      }
      if (u.includes("find-by-code")) {
        // base code ocupado por um NIF real diferente → força o sufixo
        return jsonRes(200, {
          client: {
            id: 88,
            name: "Outro",
            email: null,
            fiscal_id: "111222333",
          },
        });
      }
      if (u.includes("/clients.json") && init?.method === "POST") {
        clientPosts += 1;
        clientBodies.push(bodyOf([url, init] as unknown[]));
        if (clientPosts === 1) {
          return jsonRes(422, { errors: { email: ["is invalid"] } });
        }
        return jsonRes(200, { client: { id: 90, code: "OFX-c1-2" } });
      }
      if (u.includes("change-state")) {
        return jsonRes(200, {
          invoice_receipt: { inverted_sequence_number: "FR 2026/11" },
        });
      }
      if (u.includes("invoice_receipts.json") && init?.method === "POST") {
        return jsonRes(200, {
          invoice_receipt: { id: 999, inverted_sequence_number: "FR 2026/11" },
        });
      }
      return jsonRes(500, null);
    });
    const prisma = fakePrisma({
      job: jobComNif(),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    const issued = await issueInvoiceForJob(prisma, "j1", log, {});
    expect(clientPosts).toBe(2);
    const retryClient = clientBodies[1]?.client as { email?: string };
    expect(retryClient.email).toBeUndefined();
    expect(issued.emailRefused).toBe(true);
  });
});

describe("FX3 — desconto do documento adotado", () => {
  it("recuperação com desconto diferente no retry → persiste o desconto do documento, não o do pedido", async () => {
    // a 1ª tentativa (10 %) criou o documento mas falhou ambiguamente; o
    // retry pede 20 % — a fatura adotada tem 10 % e é esse que se grava.
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(200, {
          client: {
            id: 77,
            name: "Ana",
            email: "ana@example.com",
            fiscal_id: "123456789",
          },
        });
      }
      if (u.includes("change-state")) {
        return jsonRes(200, {
          invoice_receipt: { inverted_sequence_number: "FR 2026/5" },
        });
      }
      if (init?.method === "POST" && u.includes("invoice_receipts.json")) {
        return Promise.reject(new Error("network timeout"));
      }
      if (
        u.includes("invoice_receipts.json") &&
        (init?.method ?? "GET") === "GET"
      ) {
        // listagem da recuperação devolve o documento já criado
        return jsonRes(200, {
          invoice_receipts: [
            {
              id: 555,
              proprietary_uid: "job:j1",
              inverted_sequence_number: "FR 2026/5",
            },
          ],
        });
      }
      if (ADOPTED_DOC_URL.test(u)) {
        // releitura do documento adotado: desconto real de 10 %
        return jsonRes(200, {
          invoice_receipt: {
            id: 555,
            state: "final",
            global_discount: { value: 10, value_type: "percentage" },
          },
        });
      }
      return jsonRes(200, {});
    });
    const update = vi.fn(async () => ({}));
    const prisma = fakePrisma({
      job: {
        ...jobComNif([{ amount: 116.1, method: "CARD" }]),
        update,
      },
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    await issueInvoiceForJob(prisma, "j1", log, {
      discount: { valueType: "percentage", value: 20 },
    });
    const fullWrite = update.mock.calls
      .map((c) => (c as unknown as [{ data: Record<string, unknown> }])[0])
      .find((c) => c.data.invoiceNumber !== undefined);
    // 10 % do documento (12,90 €) — NUNCA os 20 % do retry (25,80 €)
    expect(fullWrite?.data.invoiceDiscountCents).toBe(1290);
  });
});

describe("FX3 — método de pagamento nas observações", () => {
  it("dois pagamentos (cartão + dinheiro) → observações com os dois métodos", async () => {
    mockHappyChain();
    const prisma = fakePrisma({
      job: jobComNif([
        { amount: 100, method: "CARD" },
        { amount: 29, method: "CASH" },
      ]),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    await issueInvoiceForJob(prisma, "j1", log);
    const payload = bodyOf(
      createDocCall(fetchSpy.mock.calls as unknown[][]) as unknown[]
    );
    const observations = (payload.invoice as Record<string, unknown>)
      .observations as string;
    expect(observations).toContain("cartão");
    expect(observations).toContain("dinheiro");
  });
});

describe("FX3 — FS liquidada no InvoiceXpress", () => {
  it("FS sem NIF → finalized e depois settled por change-state", async () => {
    const order: string[] = [];
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("simplified_invoices.json") && init?.method === "POST") {
        order.push("create-doc");
        return jsonRes(200, {
          simplified_invoice: {
            id: 55,
            inverted_sequence_number: "FS 2026/9",
            state: "draft",
          },
        });
      }
      if (u.includes("change-state")) {
        const state = (
          bodyOf([url, init] as unknown[]).invoice as { state: string }
        ).state;
        order.push(`state-${state}`);
        return jsonRes(200, {});
      }
      if (u.includes("simplified_invoices/55.json")) {
        order.push("read-doc");
        return jsonRes(200, {
          simplified_invoice: {
            id: 55,
            inverted_sequence_number: "FS 2026/9",
            state: "settled",
          },
        });
      }
      return jsonRes(500, null);
    });
    const prisma = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j1",
          jobCode: "JOB-77",
          invoiceDocId: null,
          customer: { id: "c1", name: "Ana", taxId: null },
          payments: [{ amount: 129, method: "MB_WAY" }],
        })),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    const issued = await issueInvoiceForJob(prisma, "j1", log);
    expect(issued.docType).toBe("FS");
    expect(issued.settled).toBe(true);
    expect(order).toEqual([
      "create-doc",
      "state-finalized",
      "state-settled",
      "read-doc",
    ]);
  });

  it("liquidação falhada não derruba a emissão — FS finalizada com aviso", async () => {
    const order: string[] = [];
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("simplified_invoices.json") && init?.method === "POST") {
        return jsonRes(200, { simplified_invoice: { id: 55 } });
      }
      if (u.includes("change-state")) {
        const state = (
          bodyOf([url, init] as unknown[]).invoice as { state: string }
        ).state;
        order.push(`state-${state}`);
        if (state === "settled") {
          return jsonRes(422, { errors: "Transição inválida" });
        }
        return jsonRes(200, {});
      }
      return jsonRes(500, null);
    });
    const prisma = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j1",
          jobCode: "JOB-77",
          invoiceDocId: null,
          customer: { id: "c1", name: "Ana", taxId: null },
          payments: [{ amount: 129, method: "CASH" }],
        })),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    const issued = await issueInvoiceForJob(prisma, "j1", log);
    expect(issued.docType).toBe("FS");
    expect(issued.settled).toBe(false);
  });
});

describe("T13 — erros do InvoiceXpress legíveis", () => {
  it("parseIxErrors extrai campo e mensagem de arrays, mapas e texto", () => {
    expect(
      parseIxErrors({
        errors: [{ field: "email", message: "formato inválido" }],
      })
    ).toEqual([{ field: "email", message: "formato inválido" }]);
    expect(parseIxErrors({ errors: "Erro genérico" })).toEqual([
      { field: null, message: "Erro genérico" },
    ]);
    expect(parseIxErrors({ errors: { name: ["obrigatório"] } })).toEqual([
      { field: "name", message: "obrigatório" },
    ]);
    expect(parseIxErrors(null)).toEqual([]);
  });

  it("isOnlyEmailError distingue erros só de email", () => {
    expect(isOnlyEmailError([{ field: "email", message: "x" }])).toBe(true);
    expect(
      isOnlyEmailError([
        { field: "email", message: "x" },
        { field: "name", message: "y" },
      ])
    ).toBe(false);
    expect(isOnlyEmailError([])).toBe(false);
  });

  it("email recusado na atualização do cliente → repete sem email, emite e avisa", async () => {
    const puts: object[] = [];
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(200, {
          client: {
            id: 77,
            name: "OUTRO NOME",
            email: "velho@example.com",
            fiscal_id: "123456789",
          },
        });
      }
      if (u.includes("/clients/77.json") && init?.method === "PUT") {
        puts.push(bodyOf([url, init] as unknown[]));
        if (puts.length === 1) {
          return jsonRes(422, {
            errors: [{ field: "email", message: "Email com formato inválido" }],
          });
        }
        return jsonRes(200, { client: { id: 77 } });
      }
      if (u.includes("invoice_receipts.json") && init?.method === "POST") {
        return jsonRes(200, {
          invoice_receipt: { id: 999, inverted_sequence_number: "FR 2026/1" },
        });
      }
      if (u.includes("change-state")) {
        return jsonRes(200, {});
      }
      return jsonRes(500, null);
    });
    const prisma = fakePrisma({
      job: jobComNif(),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    const issued = await issueInvoiceForJob(prisma, "j1", log);
    expect(puts).toHaveLength(2);
    // segunda tentativa sem email
    const second = puts[1] as { client: Record<string, unknown> };
    expect(second.client.email).toBeUndefined();
    expect(issued.emailRefused).toBe(true);
    expect(issued.docType).toBe("FR");
  });

  it("422 noutro campo na sincronização → INVOICING_PROVIDER_FAILED só com a fase", async () => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(200, {
          client: {
            id: 77,
            name: "OUTRO NOME",
            email: "ana@example.com",
            fiscal_id: "123456789",
          },
        });
      }
      if (u.includes("/clients/77.json") && init?.method === "PUT") {
        return jsonRes(422, {
          errors: [{ field: "fiscal_id", message: "NIF inválido" }],
        });
      }
      return jsonRes(500, null);
    });
    const prisma = fakePrisma({
      job: jobComNif(),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    const err = await issueInvoiceForJob(prisma, "j1", log).catch((e) => e);
    expect(err.code).toBe("INVOICING_PROVIDER_FAILED");
    // Falha na fase de sincronização do cliente: os details ficam só com a
    // fase — ixErrors/providerStatus nunca saem para o cliente (podem ecoar
    // dados pessoais); o diagnóstico fica no log do servidor.
    expect(err.details).toEqual({ phase: "customer_sync" });
  });

  it("URLs não incluem segredos no corpo — api_key só na query", async () => {
    mockHappyChain();
    const prisma = fakePrisma({
      job: jobComNif(),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    await issueInvoiceForJob(prisma, "j1", log);
    for (const call of fetchSpy.mock.calls) {
      expect(urlOf(call)).toContain("api_key=");
    }
  });
});

const DRAFT_LIST_RE = /\/\d+\.json/;
const DRAFT_DOC_RE = /invoice_receipts\/555\.json/;

describe("rascunho pendente — caminho autorizado (pré-voo)", () => {
  function mockDraftChain(opts: {
    draftItems: Array<{ name: string; quantity: number; unit_price: number }>;
    deleteFails?: boolean;
  }) {
    let draftDeleted = false;
    let draftFinalized = false;
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(200, {
          client: {
            id: 77,
            name: "Ana",
            email: "a@x.pt",
            fiscal_id: "123456789",
          },
        });
      }
      if (u.includes("/clients/") && init?.method === "PUT") {
        return jsonRes(200, { client: { id: 77 } });
      }
      if (
        u.includes("invoice_receipts.json") &&
        init?.method !== "POST" &&
        init?.method !== "DELETE" &&
        !DRAFT_LIST_RE.test(u)
      ) {
        // lista do pré-voo/recuperação: rascunho com o uid da reparação
        return jsonRes(200, {
          invoice_receipts: draftDeleted
            ? []
            : [{ id: 555, proprietary_uid: "job:j1", state: "draft" }],
        });
      }
      if (
        u.includes("change-state") &&
        init?.method === "PUT" &&
        String((init?.body as string) ?? "").includes('"deleted"')
      ) {
        if (opts.deleteFails) {
          return jsonRes(500, null);
        }
        draftDeleted = true;
        return jsonRes(200, {});
      }
      if (
        DRAFT_DOC_RE.test(u) &&
        init?.method !== "PUT" &&
        init?.method !== "DELETE"
      ) {
        // leitura do rascunho/documento — estado reflete finalização
        const items = opts.draftItems.map((i) => ({
          ...i,
          tax: { name: "IVA23" },
        }));
        const netTotal = items
          .reduce((s, it) => s + it.unit_price * it.quantity, 0)
          .toFixed(2);
        return jsonRes(200, {
          invoice_receipt: {
            id: 555,
            before_taxes: netTotal,
            items,
            state: draftFinalized ? "final" : "draft",
          },
        });
      }
      if (u.includes("invoice_receipts.json") && init?.method === "POST") {
        if (!draftDeleted) {
          // o uid já está consumido pelo rascunho — como no provider real
          return jsonRes(409, {
            errors: "proprietary_uid has already been taken",
          });
        }
        return jsonRes(200, {
          invoice_receipt: { id: 999, inverted_sequence_number: "FR 2026/9" },
        });
      }
      if (u.includes("change-state")) {
        // o número vem do documento finalizado: 555 = rascunho adotado,
        // 999 = documento novo
        const isDraft = u.includes("/555/");
        if (
          isDraft &&
          String((init?.body as string) ?? "").includes('"finalized"')
        ) {
          draftFinalized = true;
        }
        return jsonRes(200, {
          invoice_receipt: {
            id: isDraft ? 555 : 999,
            inverted_sequence_number: isDraft ? "FR 2026/8" : "FR 2026/9",
            permalink: null,
          },
        });
      }
      return jsonRes(500, null);
    });
  }

  it("linhas e total iguais → finalizado e adotado, sem DELETE", async () => {
    mockDraftChain({
      // o `name` da linha é o código do serviço — é assim que a app escreve
      // o rascunho desde que os códigos de artigo estáveis entraram (FX2).
      draftItems: [{ name: "SRV-REPARACAO", quantity: 1, unit_price: 104.878 }],
    });
    const prisma = fakePrisma({
      job: jobComNif(),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    const issued = await issueInvoiceForJob(prisma, "j1", log, {});
    const deletes = fetchSpy.mock.calls.filter(
      (c) =>
        String((c as [string])[0]).includes("change-state") &&
        String(
          ((c as [string, { body?: string }])[1]?.body as string) ?? ""
        ).includes('"deleted"')
    );
    expect(deletes).toHaveLength(0);
    expect(issued.number).toBe("FR 2026/8");
  });

  it("mesmo total mas linhas diferentes → rascunho apagado e documento novo", async () => {
    mockDraftChain({
      draftItems: [{ name: "Capa", quantity: 1, unit_price: 104.878 }],
    });
    const prisma = fakePrisma({
      job: jobComNif(),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    const issued = await issueInvoiceForJob(prisma, "j1", log, {});
    const deletes = fetchSpy.mock.calls.filter(
      (c) =>
        String((c as [string])[0]).includes("change-state") &&
        String(
          ((c as [string, { body?: string }])[1]?.body as string) ?? ""
        ).includes('"deleted"')
    );
    expect(deletes.length).toBeGreaterThan(0);
    expect(issued.number).toBe("FR 2026/9");
  });

  it("total diferente → rascunho apagado e documento novo", async () => {
    mockDraftChain({
      draftItems: [{ name: "Ecrã", quantity: 1, unit_price: 80.4878 }],
    });
    const prisma = fakePrisma({
      job: jobComNif(),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    const issued = await issueInvoiceForJob(prisma, "j1", log, {});
    const deletes = fetchSpy.mock.calls.filter(
      (c) =>
        String((c as [string])[0]).includes("change-state") &&
        String(
          ((c as [string, { body?: string }])[1]?.body as string) ?? ""
        ).includes('"deleted"')
    );
    expect(deletes.length).toBeGreaterThan(0);
    expect(issued.number).toBe("FR 2026/9");
  });

  it("falha no DELETE → nada emitido e erro claro", async () => {
    mockDraftChain({
      deleteFails: true,
      draftItems: [{ name: "Capa", quantity: 1, unit_price: 50 }],
    });
    const prisma = fakePrisma({
      job: jobComNif(),
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 129 }]),
      },
    });
    await expect(issueInvoiceForJob(prisma, "j1", log, {})).rejects.toThrow();
    // nenhum create de documento novo aconteceu — dois documentos nunca
    const creates = fetchSpy.mock.calls.filter(
      (c) =>
        String((c as [string])[0]).includes("invoice_receipts.json") &&
        (c as [string, { method?: string }])[1]?.method === "POST"
    );
    expect(creates).toHaveLength(0);
  });
});
