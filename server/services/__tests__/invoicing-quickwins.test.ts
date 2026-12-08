// FX-QW — testes dos quick wins de faturação com o InvoiceXpress SIMULADO
// (nunca contra uma conta real). Cada teste documenta o caso mínimo pedido.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installInvoicingCloudShim } from "./invoicing-cloud-shim.js";

const mocks = vi.hoisted(() => ({
  decryptSecret: vi.fn(),
}));

vi.mock("../../lib/crypto.js", () => ({
  decryptSecret: mocks.decryptSecret,
}));

import {
  issueInvoiceForJob,
  issueInvoiceForSale,
} from "../invoicing.service.js";

const log = {
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as never;

const SETTINGS = {
  cloudEntitlements: ["invoicing"],
  cloudSyncedAt: new Date(),
  cloudApiUrl: "https://cloud.example.test",
  cloudShopTokenEncrypted: "enc-cloud-token",
  invoicingEnabled: true,
  invoicingTaxName: "IVA23",
};

const CUSTOMER = {
  id: "c1",
  name: "Joana Silva",
  email: "joana@example.com",
  taxId: "123456789",
};

function fakePrisma(overrides: Record<string, unknown> = {}) {
  return {
    job: {
      findUnique: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    jobPart: { findMany: vi.fn(async () => []) },
    jobRepair: { findMany: vi.fn(async () => []) },
    sale: {
      findUnique: vi.fn(async () => ({
        id: "s1",
        saleCode: "VND-1",
        invoiceDocId: null,
        customer: { ...CUSTOMER },
        items: [
          { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
        ],
        payments: [{ amount: 12.3 }],
      })),
      update: vi.fn(async () => ({})),
    },
    customer: {
      update: vi.fn(async () => ({})),
    },
    shopSettings: {
      findUnique: vi.fn(async () => ({ ...SETTINGS })),
    },
    ...overrides,
  } as never;
}

function jsonRes(status: number, body: object | null) {
  return Promise.resolve({
    json: () => Promise.resolve(body),
    ok: status >= 200 && status < 300,
    status,
  } as Response);
}

let fetchSpy: ReturnType<typeof vi.fn>;

const CLIENT_CODE_RE = /client_code=([^&]+)/;

function bodyOf(call: unknown[]): Record<string, unknown> {
  return JSON.parse((call as [string, { body: string }])[1].body);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decryptSecret.mockReturnValue("secret-api-key");
  fetchSpy = vi.fn();
  installInvoicingCloudShim(fetchSpy);
});

describe("T5 — cliente sempre atualizado no InvoiceXpress", () => {
  it("nome mudado na app → PUT /clients/<id> ANTES de criar o documento", async () => {
    const order: string[] = [];
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        order.push("find");
        // existe mas com o nome ANTIGO
        return jsonRes(200, {
          client: {
            id: 77,
            name: "Joana ANTIGA",
            email: "joana@example.com",
            fiscal_id: "123456789",
          },
        });
      }
      if (u.includes("/clients/77.json") && init?.method === "PUT") {
        order.push("put-client");
        return jsonRes(200, { client: { id: 77 } });
      }
      if (u.includes("invoice_receipts.json") && init?.method === "POST") {
        order.push("create-doc");
        return jsonRes(200, {
          invoice_receipt: {
            id: 999,
            inverted_sequence_number: "FR 2026/1",
            permalink: "https://x",
          },
        });
      }
      if (u.includes("change-state")) {
        order.push("finalize");
        return jsonRes(200, { invoice_receipt: { state: "final" } });
      }
      return jsonRes(500, null);
    });
    await issueInvoiceForSale(fakePrisma(), "s1", log);
    expect(order).toEqual(["find", "put-client", "create-doc", "finalize"]);
  });

  it("cliente inexistente no InvoiceXpress (404) → não há PUT, criação automática", async () => {
    const order: string[] = [];
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        order.push("find");
        return jsonRes(404, null);
      }
      if (init?.method === "PUT" && u.includes("clients/")) {
        order.push("put-client");
        return jsonRes(200, {});
      }
      if (init?.method === "POST") {
        order.push("create-doc");
        return jsonRes(200, {
          invoice_receipt: { id: 1, inverted_sequence_number: "FR 2026/1" },
        });
      }
      order.push("finalize");
      return jsonRes(200, {});
    });
    await issueInvoiceForSale(fakePrisma(), "s1", log);
    expect(order).toEqual(["find", "create-doc", "finalize"]);
  });

  it("NIF remoto vazio → PUT com o NIF novo", async () => {
    let putBody: Record<string, unknown> | null = null;
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(200, {
          client: {
            id: 77,
            name: "Joana Silva",
            email: "joana@example.com",
            fiscal_id: "", // NIF vazio no InvoiceXpress
          },
        });
      }
      if (init?.method === "PUT" && u.includes("clients/")) {
        putBody = JSON.parse(String(init.body));
        return jsonRes(200, { client: { id: 77 } });
      }
      if (init?.method === "POST") {
        return jsonRes(200, {
          invoice_receipt: { id: 1, inverted_sequence_number: "FR 2026/1" },
        });
      }
      return jsonRes(200, {});
    });
    await issueInvoiceForSale(fakePrisma(), "s1", log);
    expect(putBody).not.toBeNull();
    expect(
      (putBody as never as { client: { fiscal_id: string } }).client.fiscal_id
    ).toBe("123456789");
  });

  it("NIF remoto genérico (999999990) → PUT com o NIF novo", async () => {
    let putBody: Record<string, unknown> | null = null;
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(200, {
          client: {
            id: 77,
            name: "Joana Silva",
            email: "joana@example.com",
            fiscal_id: "999999990", // consumidor final genérico
          },
        });
      }
      if (init?.method === "PUT" && u.includes("clients/")) {
        putBody = JSON.parse(String(init.body));
        return jsonRes(200, { client: { id: 77 } });
      }
      if (init?.method === "POST") {
        return jsonRes(200, {
          invoice_receipt: { id: 1, inverted_sequence_number: "FR 2026/1" },
        });
      }
      return jsonRes(200, {});
    });
    await issueInvoiceForSale(fakePrisma(), "s1", log);
    expect(putBody).not.toBeNull();
    expect(
      (putBody as never as { client: { fiscal_id: string } }).client.fiscal_id
    ).toBe("123456789");
  });

  it("NIF real diferente → cliente NOVO OFX-<id>-2, documento usa-o, código guardado na app", async () => {
    const order: string[] = [];
    let createClientBody: Record<string, unknown> | null = null;
    let docBody: Record<string, unknown> | null = null;
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (
        u.includes("find-by-code") &&
        u.includes("OFX-c1") &&
        !u.includes("-2")
      ) {
        order.push("find-base");
        return jsonRes(200, {
          client: {
            id: 77,
            name: "Joana Silva",
            email: "joana@example.com",
            fiscal_id: "111222333", // NIF REAL diferente — não se altera
          },
        });
      }
      if (u.includes("find-by-code") && u.includes("-2")) {
        order.push("find-suffix");
        return jsonRes(404, null); // o -2 ainda não existe
      }
      if (u.includes("/clients.json") && init?.method === "POST") {
        order.push("create-client");
        createClientBody = JSON.parse(String(init.body));
        return jsonRes(201, { client: { id: 88 } });
      }
      if (u.includes("invoice_receipts.json") && init?.method === "POST") {
        order.push("create-doc");
        docBody = JSON.parse(String(init.body));
        return jsonRes(200, {
          invoice_receipt: { id: 1, inverted_sequence_number: "FR 2026/1" },
        });
      }
      if (init?.method === "PUT" && u.includes("clients/77")) {
        throw new Error("NUNCA pode alterar o cliente com NIF real diferente");
      }
      if (u.includes("change-state")) {
        order.push("finalize");
      }
      return jsonRes(200, {});
    });
    const customerUpdate = vi.fn(async () => ({}));
    const prisma = fakePrisma({
      customer: { update: customerUpdate },
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-nif2",
          saleCode: "VND-NIF2",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    await issueInvoiceForSale(prisma, "s-nif2", log);
    expect(order).toEqual([
      "find-base",
      "find-suffix",
      "create-client",
      "create-doc",
      "finalize",
    ]);
    expect(
      (
        createClientBody as never as {
          client: { code: string; fiscal_id: string };
        }
      ).client
    ).toMatchObject({ code: "OFX-c1-2", fiscal_id: "123456789" });
    // o documento usa o código NOVO
    expect(
      (docBody as never as { invoice: { client: { code: string } } }).invoice
        .client.code
    ).toBe("OFX-c1-2");
    // e o código fica guardado no cliente da app para as próximas emissões
    expect(customerUpdate).toHaveBeenCalledWith({
      data: { invoicingClientCode: "OFX-c1-2" },
      where: { id: "c1" },
    });
  });

  it("cliente já com código -2 em uso e NIF mudou outra vez → sobe para -3", async () => {
    const codes: string[] = [];
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        const m = u.match(CLIENT_CODE_RE);
        codes.push(decodeURIComponent(m?.[1] ?? ""));
        if (u.includes("OFX-c1-3")) {
          return jsonRes(404, null);
        }
        // o -2 existe mas com NIF real diferente outra vez
        return jsonRes(200, {
          client: {
            id: 88,
            name: "Joana Silva",
            email: "joana@example.com",
            fiscal_id: "555666777",
          },
        });
      }
      if (u.includes("/clients.json") && init?.method === "POST") {
        return jsonRes(201, { client: { id: 99 } });
      }
      if (init?.method === "POST") {
        return jsonRes(200, {
          invoice_receipt: { id: 1, inverted_sequence_number: "FR 2026/1" },
        });
      }
      return jsonRes(200, {});
    });
    const customerUpdate = vi.fn(async () => ({}));
    const prisma = fakePrisma({
      customer: { update: customerUpdate },
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-nif3",
          saleCode: "VND-NIF3",
          invoiceDocId: null,
          customer: { ...CUSTOMER, invoicingClientCode: "OFX-c1-2" },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    await issueInvoiceForSale(prisma, "s-nif3", log);
    // o base é sondado primeiro (revisitação) e só depois a cadeia de sufixos
    expect(codes[0]).toBe("OFX-c1");
    expect(codes[1]).toBe("OFX-c1-2");
    expect(codes).toContain("OFX-c1-3");
    expect(customerUpdate).toHaveBeenCalledWith({
      data: { invoicingClientCode: "OFX-c1-3" },
      where: { id: "c1" },
    });
  });

  it("email removido na app (RGPD) → PUT limpa o campo no provider, sem loop de GET+PUT", async () => {
    let putBody: Record<string, unknown> | null = null;
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(200, {
          client: {
            id: 77,
            name: "Joana Silva",
            email: "ainda-la-esta@example.com", // remoto conserva o email
            fiscal_id: "123456789",
          },
        });
      }
      if (init?.method === "PUT" && u.includes("clients/")) {
        putBody = JSON.parse(String(init.body));
        return jsonRes(200, { client: { id: 77 } });
      }
      if (init?.method === "POST") {
        return jsonRes(200, {
          invoice_receipt: { id: 1, inverted_sequence_number: "FR 2026/1" },
        });
      }
      return jsonRes(200, {});
    });
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-norm",
          saleCode: "VND-N",
          invoiceDocId: null,
          customer: { ...CUSTOMER, email: "" }, // limpo na app
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    await issueInvoiceForSale(prisma, "s-norm", log);
    expect(putBody).not.toBeNull();
    // string vazia — NÃO undefined: omitir conservava o email antigo
    expect(
      (putBody as never as { client: { email: string } }).client.email
    ).toBe("");
  });

  it("consumidor final (sem NIF) → não procura nem toca em clientes", async () => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("clients")) {
        throw new Error("não devia procurar cliente");
      }
      if (init?.method === "POST") {
        return jsonRes(200, {
          simplified_invoice: { id: 5, inverted_sequence_number: "FS 2026/1" },
        });
      }
      return jsonRes(200, {});
    });
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s1",
          saleCode: "VND-1",
          invoiceDocId: null,
          customer: { ...CUSTOMER, taxId: null },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    await issueInvoiceForSale(prisma, "s1", log);
    expect(fetchSpy).toHaveBeenCalled();
  });
});

describe("robustez — emissão idempotente mesmo depois de reiniciar", () => {
  it("o create envia proprietary_uid estável no TOP-LEVEL do body", async () => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST") {
        return jsonRes(200, {
          invoice_receipt: { id: 1, inverted_sequence_number: "FR 2026/1" },
        });
      }
      return jsonRes(200, {});
    });
    await issueInvoiceForSale(fakePrisma(), "s1", log);
    const postCall = fetchSpy.mock.calls.find(
      (c) =>
        String(c[0]).includes("invoice_receipts.json") &&
        (c[1] as RequestInit)?.method === "POST"
    );
    expect(postCall).toBeDefined();
    const body = bodyOf(postCall as unknown[]);
    // top-level: IRMÃO de "invoice", não dentro — verificado contra a doc v2
    expect(body.proprietary_uid).toBe("sale:s1");
    expect(
      (body.invoice as Record<string, unknown>).proprietary_uid
    ).toBeUndefined();
  });

  it.each([
    { details: { before_taxes: 100, taxes: 6 }, expected: 6 },
    { details: { before_taxes: 100, taxes: 0 }, expected: 0 },
    { details: { before_taxes: 100, taxes: null }, expected: null },
    {
      details: {
        before_taxes: 100,
        taxes: null,
        items: [{ tax: { name: "IVA6" } }],
      },
      expected: 6,
    },
    {
      // o valor numérico do imposto tem prioridade sobre o nome
      details: {
        before_taxes: 100,
        taxes: null,
        items: [{ tax: { name: "Isento", value: 0 } }],
      },
      expected: 0,
    },
    {
      // «Isento» sem valor numérico NUNCA pode cair no fallback de 23 %
      details: {
        before_taxes: 100,
        taxes: null,
        items: [{ tax: { name: "Isento" } }],
      },
      expected: null,
    },
    {
      // nome livre que CONTÉM um código — não é um código IVA<n> completo
      details: {
        before_taxes: 100,
        taxes: null,
        items: [{ tax: { name: "Isento IVA23" } }],
      },
      expected: null,
    },
    { details: { before_taxes: null, taxes: 6 }, expected: null },
  ])("timeout no create → adota documento com taxa $expected", async ({
    details,
    expected,
  }) => {
    let posts = 0;
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST") {
        posts += 1;
        return Promise.reject(new Error("network timeout")); // falha ambígua
      }
      if (u.includes("/invoice_receipts/4242.json")) {
        return jsonRes(200, {
          invoice_receipt: {
            id: 4242,
            state: "final",
            ...details,
          },
        });
      }
      if (
        u.includes("invoice_receipts.json") &&
        (init?.method ?? "GET") === "GET"
      ) {
        // recuperação: listagem devolve o documento já criado no provider
        return jsonRes(200, {
          invoice_receipts: [
            {
              id: 4242,
              proprietary_uid: "sale:s-timeout",
              state: "final",
              inverted_sequence_number: "FR 2026/7",
              permalink: "https://x/7",
            },
          ],
        });
      }
      return jsonRes(200, {});
    });
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-timeout",
          saleCode: "VND-T",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    const issued = await issueInvoiceForSale(prisma, "s-timeout", log);
    expect(posts).toBe(1); // NUNCA repete o POST
    expect(issued.docId).toBe("4242");
    expect(issued.number).toBe("FR 2026/7");
    expect(issued.taxRate).toBe(expected);
  });

  it("falha na consulta de detalhes não impede ligar o documento recuperado", async () => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST") {
        return jsonRes(409, { errors: "uid already used" });
      }
      if (u.includes("/invoice_receipts/556.json")) {
        return Promise.reject(new Error("detail timeout"));
      }
      if (
        u.includes("invoice_receipts.json") &&
        (init?.method ?? "GET") === "GET"
      ) {
        return jsonRes(200, {
          invoice_receipts: [
            {
              id: 556,
              state: "final",
              reference: "VND-DETAIL",
              inverted_sequence_number: "FR 2026/13",
            },
          ],
        });
      }
      return jsonRes(200, {});
    });
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-detail",
          saleCode: "VND-DETAIL",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    const issued = await issueInvoiceForSale(prisma, "s-detail", log);
    expect(issued.docId).toBe("556");
    expect(issued.number).toBe("FR 2026/13");
    expect(issued.taxRate).toBeNull();
  });

  it("409 de uid duplicado (reinício a meio) → adota o documento existente", async () => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST") {
        return jsonRes(409, {
          errors: "There's an ongoing document creation with the provided UID",
        });
      }
      if (
        u.includes("invoice_receipts.json") &&
        (init?.method ?? "GET") === "GET"
      ) {
        return jsonRes(200, {
          invoice_receipts: [
            // sem proprietary_uid na listagem — casa pela referência única
            {
              id: 555,
              state: "final",
              reference: "VND-1",
              inverted_sequence_number: "FR 2026/8",
            },
          ],
        });
      }
      return jsonRes(200, {});
    });
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-409",
          saleCode: "VND-1",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    const issued = await issueInvoiceForSale(prisma, "s-409", log);
    expect(issued.docId).toBe("555");
  });

  it("job: a chave estável é job:<id>", async () => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST") {
        return jsonRes(200, {
          invoice_receipt: { id: 1, inverted_sequence_number: "FR 2026/1" },
        });
      }
      return jsonRes(200, {});
    });
    const prisma = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j1",
          jobCode: "RPR-1",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          payments: [{ amount: 61.5 }],
          repairs: [{ repairName: "Ecrã", price: 61.5 }],
        })),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Ecrã", price: 61.5 }]),
      },
    });
    await issueInvoiceForJob(prisma, "j1", log);
    const postCall = fetchSpy.mock.calls.find(
      (c) => (c[1] as RequestInit)?.method === "POST"
    );
    expect(bodyOf(postCall as unknown[]).proprietary_uid).toBe("job:j1");
  });

  it("corrida de cancelamento no claim → erro terminal, nunca ALREADY_INVOICED", async () => {
    const updateMany = vi.fn(async () => ({ count: 0 }));
    const prisma = fakePrisma({
      job: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce({
            id: "j-cancel",
            jobCode: "RPR-C",
            invoiceDocId: null,
            status: "IN_REPAIR",
          })
          .mockResolvedValueOnce({ status: "CANCELLED" }),
        update: vi.fn(async () => ({})),
        updateMany,
      },
    });

    await expect(
      issueInvoiceForJob(prisma, "j-cancel", log)
    ).rejects.toMatchObject({
      code: "JOB_IN_TERMINAL_STATUS",
    });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { not: "CANCELLED" },
        }),
      })
    );
    expect(
      fetchSpy.mock.calls.some((c) => (c[1] as RequestInit)?.method === "POST")
    ).toBe(false);
  });
});

describe("revisão pós-PR — recuperação alargada", () => {
  it("5xx no create é ambíguo → procura e adota em vez de duplicar", async () => {
    let posts = 0;
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        posts += 1;
        return jsonRes(500, { errors: "internal error" });
      }
      if (u.includes("change-state")) {
        return jsonRes(200, { invoice_receipt: { state: "final" } }); // finalize do rascunho adotado
      }
      if (
        u.includes("invoice_receipts.json") &&
        (init?.method ?? "GET") === "GET"
      ) {
        return jsonRes(200, {
          invoice_receipts: [
            {
              id: 777,
              proprietary_uid: "sale:s-5xx",
              state: "final",
              inverted_sequence_number: "FR 2026/9",
            },
          ],
        });
      }
      return jsonRes(200, {});
    });
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-5xx",
          saleCode: "VND-5XX",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    const issued = await issueInvoiceForSale(prisma, "s-5xx", log);
    expect(posts).toBe(1);
    expect(issued.docId).toBe("777");
  });

  it("422 documentado (uid em gravação) → adota o documento existente", async () => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        return jsonRes(422, {
          errors: "There's an ongoing document creation with the provided UID",
        });
      }
      if (
        u.includes("invoice_receipts.json") &&
        (init?.method ?? "GET") === "GET"
      ) {
        return jsonRes(200, {
          invoice_receipts: [
            {
              id: 888,
              state: "final",
              reference: "VND-422",
              inverted_sequence_number: "FR 2026/10",
            },
          ],
        });
      }
      return jsonRes(200, {});
    });
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-422",
          saleCode: "VND-422",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    const issued = await issueInvoiceForSale(prisma, "s-422", log);
    expect(issued.docId).toBe("888");
  });

  it("rascunho adotado é finalizado na recuperação (não fica registado por finalizar)", async () => {
    const calls: string[] = [];
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        return Promise.reject(new Error("timeout"));
      }
      if (u.includes("change-state")) {
        calls.push("finalize");
        return jsonRes(200, { invoice_receipt: { state: "final" } });
      }
      if (
        u.includes("invoice_receipts.json") &&
        (init?.method ?? "GET") === "GET"
      ) {
        calls.push("list");
        return jsonRes(200, {
          invoice_receipts: [
            {
              id: 999,
              proprietary_uid: "sale:s-draft",
              state: "final",
              inverted_sequence_number: null,
            },
          ],
        });
      }
      return jsonRes(200, {});
    });
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-draft",
          saleCode: "VND-DRAFT",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    await issueInvoiceForSale(prisma, "s-draft", log);
    expect(calls).toEqual(["list"]);
  });
});

describe("revisão r2 — 422 de validação não dispara recuperação", () => {
  it("422 sem menção ao uid propaga o erro (não adota fatura estranha)", async () => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        return jsonRes(422, { errors: "date can't be blank" });
      }
      if (
        u.includes("invoice_receipts.json") &&
        (init?.method ?? "GET") === "GET"
      ) {
        return jsonRes(200, {
          invoice_receipts: [
            {
              id: 555,
              reference: "VND-422V",
              inverted_sequence_number: "FR 2026/11",
            },
          ],
        });
      }
      return jsonRes(200, {});
    });
    const saleUpdate = vi.fn(async () => ({}));
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-422v",
          saleCode: "VND-422V",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: saleUpdate,
      },
    });
    await expect(issueInvoiceForSale(prisma, "s-422v", log)).rejects.toThrow();
    // e o update nunca aconteceu — nada foi adotado
    expect(saleUpdate).not.toHaveBeenCalled();
  });

  it("recuperação de rascunho usa o número/link da resposta do finalize", async () => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        return Promise.reject(new Error("timeout"));
      }
      if (u.includes("change-state")) {
        return jsonRes(200, {
          invoice: {
            id: 999,
            inverted_sequence_number: "FR 2026/12",
            permalink: "https://example.app/FR-2026-12",
          },
        });
      }
      if (u.includes("invoice_receipts/999.json")) {
        return jsonRes(200, {
          invoice: {
            id: 999,
            inverted_sequence_number: "FR 2026/12",
            permalink: "https://example.app/FR-2026-12",
            state: "final",
          },
        });
      }
      if (
        u.includes("invoice_receipts.json") &&
        (init?.method ?? "GET") === "GET"
      ) {
        return jsonRes(200, {
          invoice_receipts: [
            {
              id: 999,
              proprietary_uid: "sale:s-draftmeta",
              state: "final",
              inverted_sequence_number: null,
            },
          ],
        });
      }
      return jsonRes(200, {});
    });
    const saleUpdate = vi.fn(async () => ({}));
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-draftmeta",
          saleCode: "VND-DM",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: saleUpdate,
      },
    });
    const issued = await issueInvoiceForSale(prisma, "s-draftmeta", log);
    expect(issued.number).toBe("FR 2026/12");
    expect(issued.permalink).toBe("https://example.app/FR-2026-12");
    // e o link é o que fica gravado na venda
    expect(saleUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          invoicePermalink: "https://example.app/FR-2026-12",
        }),
      })
    );
  });
});

describe("bloqueio de emissão em curso (revisão — race das linhas)", () => {
  function jobPrisma(jobOverrides: Record<string, unknown> = {}) {
    return fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j1",
          jobCode: "REP-1",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          payments: [{ amount: 50 }],
          ...jobOverrides,
        })),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      jobPart: {
        findMany: vi.fn(async () => [
          { partName: "Ecra", quantity: 1, unitPrice: 50 },
        ]),
      },
      jobRepair: { findMany: vi.fn(async () => []) },
    });
  }

  it("reclama a reparação antes de congelar as linhas e liberta no fim", async () => {
    const prisma = jobPrisma();
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        return jsonRes(201, {
          invoice: { id: 42, inverted_sequence_number: null },
        });
      }
      if (u.includes("change-state")) {
        return jsonRes(200, {
          invoice: { id: 42, inverted_sequence_number: "FR 2026/1" },
        });
      }
      return jsonRes(200, {});
    });
    await issueInvoiceForJob(prisma as never, "j1", log);
    const updateMany = (
      prisma as never as { job: { updateMany: ReturnType<typeof vi.fn> } }
    ).job.updateMany;
    // 1ª chamada: claim com a marca; última: limpeza (null)
    const first = updateMany.mock.calls[0][0] as {
      data: { invoiceIssuingAt: Date | null };
      where: { invoiceDocId: null };
    };
    expect(first.data.invoiceIssuingAt).toBeInstanceOf(Date);
    expect(first.where.invoiceDocId).toBeNull();
    const last = updateMany.mock.calls.at(-1)?.[0] as {
      data: { invoiceIssuingAt: Date | null };
    };
    expect(last.data.invoiceIssuingAt).toBeNull();
  });

  it("claim falha (marca fresca de outra emissão) → ALREADY_INVOICED sem emitir", async () => {
    const prisma = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j2",
          jobCode: "REP-2",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
        })),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      jobPart: {
        findMany: vi.fn(async () => [
          { partName: "Ecra", quantity: 1, unitPrice: 50 },
        ]),
      },
      jobRepair: { findMany: vi.fn(async () => []) },
    });
    fetchSpy.mockImplementation(() => jsonRes(200, {}));
    await expect(
      issueInvoiceForJob(prisma as never, "j2", log)
    ).rejects.toThrow();
    // nenhum pedido ao provider aconteceu
    expect(fetchSpy).not.toHaveBeenCalled();
    // e a marca de quem a detém NÃO foi limpa — só o claim (1 chamada)
    const updateMany = (
      prisma as never as { job: { updateMany: ReturnType<typeof vi.fn> } }
    ).job.updateMany;
    expect(updateMany).toHaveBeenCalledTimes(1);
    const only = updateMany.mock.calls[0][0] as {
      data: { invoiceIssuingAt: Date | null };
    };
    expect(only.data.invoiceIssuingAt).toBeInstanceOf(Date);
  });

  it("marca é libertada mesmo quando a emissão falha", async () => {
    const prisma = jobPrisma();
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        return jsonRes(422, { errors: "date can't be blank" });
      }
      return jsonRes(200, {});
    });
    await expect(
      issueInvoiceForJob(prisma as never, "j1", log)
    ).rejects.toThrow();
    const updateMany = (
      prisma as never as { job: { updateMany: ReturnType<typeof vi.fn> } }
    ).job.updateMany;
    const last = updateMany.mock.calls.at(-1)?.[0] as {
      data: { invoiceIssuingAt: Date | null };
    };
    expect(last.data.invoiceIssuingAt).toBeNull();
  });
});

describe("revisitação do código base (revisão — reversão do NIF)", () => {
  it("NIF revertido ao do base → usa o base e limpa o sufixo guardado", async () => {
    const customerUpdate = vi.fn(async () => ({}));
    const calls: string[] = [];
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        calls.push(`find:${String(CLIENT_CODE_RE.exec(u)?.[1] ?? "?")}`);
        // o base existe e tem o NIF original — ao qual a app voltou
        return jsonRes(200, {
          client: {
            id: 11,
            code: "OFX-c1",
            fiscal_id: "123456789",
            name: "Joana Silva",
            email: "joana@example.com",
          },
        });
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        return jsonRes(201, { invoice: { id: 42 } });
      }
      if (u.includes("change-state")) {
        return jsonRes(200, { invoice: { id: 42 } });
      }
      return jsonRes(200, {});
    });
    const prisma = fakePrisma({
      customer: { update: customerUpdate },
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-revert",
          saleCode: "VND-RV",
          invoiceDocId: null,
          // a app guardou o sufixo quando o NIF mudou; entretanto o NIF
          // foi revertido ao original
          customer: { ...CUSTOMER, invoicingClientCode: "OFX-c1-2" },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    await issueInvoiceForSale(prisma as never, "s-revert", log);
    // sondou o base — e nunca o sufixo
    expect(calls).toEqual(["find:OFX-c1"]);
    // e limpou a marca na app
    expect(customerUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { invoicingClientCode: null },
      })
    );
  });

  it("base com NIF real diferente → salta para o sufixo guardado", async () => {
    const calls: string[] = [];
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        const code = String(CLIENT_CODE_RE.exec(u)?.[1] ?? "?");
        calls.push(`find:${code}`);
        if (code === "OFX-c1") {
          return jsonRes(200, {
            client: {
              id: 11,
              code: "OFX-c1",
              fiscal_id: "999999999", // real, diferente do local 123456789
              name: "Joana Silva",
              email: "joana@example.com",
            },
          });
        }
        return jsonRes(200, {
          client: {
            id: 12,
            code: "OFX-c1-2",
            fiscal_id: "123456789",
            name: "Joana Silva",
            email: "joana@example.com",
          },
        });
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        const body = JSON.parse((init?.body as string) ?? "{}");
        calls.push(`doc:${body.invoice.client.code}`);
        return jsonRes(201, { invoice: { id: 42 } });
      }
      if (u.includes("change-state")) {
        return jsonRes(200, { invoice: { id: 42 } });
      }
      return jsonRes(200, {});
    });
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-chain",
          saleCode: "VND-CH",
          invoiceDocId: null,
          customer: { ...CUSTOMER, invoicingClientCode: "OFX-c1-2" },
          items: [
            { name: "Capa", quantity: 1, unitPrice: 12.3, lineTotal: 12.3 },
          ],
          payments: [{ amount: 12.3 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    await issueInvoiceForSale(prisma as never, "s-chain", log);
    expect(calls).toEqual(["find:OFX-c1", "find:OFX-c1-2", "doc:OFX-c1-2"]);
  });
});

describe("emissão só com cobrança completa (revisão — FR certifica liquidação)", () => {
  function jobWithPayments(payments: { amount: number }[]) {
    return fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j-bal",
          jobCode: "REP-BAL",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          depositAmount: 0,
          payments,
        })),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      jobPart: { findMany: vi.fn(async () => []) },
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "Reparação", price: 200 }]),
      },
    });
  }

  it("reparação de 200 € com 50 € pagos → INVOICE_BALANCE_DUE com 150 em falta, nada enviado ao provider", async () => {
    const prisma = jobWithPayments([{ amount: 50 }]);
    fetchSpy.mockImplementation(() => jsonRes(200, {}));
    await expect(
      issueInvoiceForJob(prisma as never, "j-bal", log)
    ).rejects.toMatchObject({
      code: "INVOICE_BALANCE_DUE",
      details: expect.objectContaining({ amountDue: "150.00" }),
    });
    // nem uma pesquisa de cliente chegou ao InvoiceXpress
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reparação paga por inteiro (200 €) → emite normalmente", async () => {
    const prisma = jobWithPayments([{ amount: 150 }, { amount: 50 }]);
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        return jsonRes(201, {
          invoice_receipt: { id: 42, inverted_sequence_number: "FR 2026/1" },
        });
      }
      return jsonRes(200, {});
    });
    const issued = await issueInvoiceForJob(prisma as never, "j-bal", log);
    expect(issued.docId).toBe("42");
  });

  it("venda FS por receber → mesma regra (recusada com o valor em falta)", async () => {
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-bal",
          saleCode: "VND-BAL",
          invoiceDocId: null,
          customer: null, // consumidor final → FS
          items: [{ name: "Capa", quantity: 1, unitPrice: 25, lineTotal: 25 }],
          payments: [{ amount: 10 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    fetchSpy.mockImplementation(() => jsonRes(200, {}));
    await expect(
      issueInvoiceForSale(prisma as never, "s-bal", log)
    ).rejects.toMatchObject({
      code: "INVOICE_BALANCE_DUE",
      details: expect.objectContaining({ amountDue: "15.00" }),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("arredondamentos do saldo (revisão — tolerâncias)", () => {
  it("resíduo de 1 cêntimo (parcelas fracionárias) não bloqueia a emissão", async () => {
    const prisma = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j-res",
          jobCode: "REP-RES",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          depositAmount: 0,
          payments: [{ amount: 89.8 }],
        })),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      jobPart: { findMany: vi.fn(async () => []) },
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "A", price: 79.9 }]),
      },
    });
    // 79,90 de serviço + totalCost de 9,91 na peça… total 89,81 — 1 cêntimo
    // acima dos 89,80 pagos: tolerado. (a peça entra pelo jobPart mock)
    (
      prisma as never as { jobPart: { findMany: ReturnType<typeof vi.fn> } }
    ).jobPart.findMany = vi.fn(async () => [
      { partName: "B", quantity: 1, totalCost: 9.91, unitPrice: 9.91 },
    ]);
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        return jsonRes(201, { invoice_receipt: { id: 42 } });
      }
      return jsonRes(200, {});
    });
    const issued = await issueInvoiceForJob(prisma as never, "j-res", log);
    expect(issued.docId).toBe("42");
  });

  it("saldo usa o totalCost da linha (não o unitPrice arredondado)", async () => {
    // unitPrice 10.005 × 1: a linha da fatura arredonda para 10.01 MAS o
    // totalCost escrito é 10.005 — o pagamento cobre o totalCost. Se o
    // saldo usasse o unitPrice arredondado exigia 1 cêntimo a mais…
    const prisma = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j-frac",
          jobCode: "REP-FRAC",
          invoiceDocId: null,
          customer: { ...CUSTOMER },
          depositAmount: 0,
          payments: [{ amount: 10.0 }],
        })),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      jobPart: {
        findMany: vi.fn(async () => [
          { partName: "X", quantity: 1, totalCost: 10.0, unitPrice: 10.005 },
        ]),
      },
      jobRepair: { findMany: vi.fn(async () => []) },
    });
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        return jsonRes(201, { invoice_receipt: { id: 43 } });
      }
      return jsonRes(200, {});
    });
    const issued = await issueInvoiceForJob(prisma as never, "j-frac", log);
    expect(issued.docId).toBe("43");
  });

  it("pagamentos são lidos DEPOIS do claim (remoção anterior não conta)", async () => {
    // 1ª leitura (validação leve): sem pagamentos nenhuns — se a emissão
    // usasse ESTA leitura para o saldo, nunca reclamava saldo em falta.
    // 2ª leitura (pós-claim): traz os pagamentos reais — 50 €, a cobrir.
    const findUnique = vi
      .fn()
      .mockResolvedValueOnce({
        id: "j-race",
        invoiceDocId: null,
        jobCode: "REP-RACE",
      })
      .mockResolvedValueOnce({
        customer: { ...CUSTOMER },
        depositAmount: 0,
        payments: [{ amount: 50 }],
      });
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const prisma = fakePrisma({
      job: { findUnique, update: vi.fn(async () => ({})), updateMany },
      jobPart: { findMany: vi.fn(async () => []) },
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "R", price: 50 }]),
      },
    });
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      if (u.includes("find-by-code")) {
        return jsonRes(404, null);
      }
      if (init?.method === "POST" && !u.includes("clients")) {
        return jsonRes(201, { invoice_receipt: { id: 44 } });
      }
      return jsonRes(200, {});
    });
    // com os 50 € da leitura pós-claim o saldo fecha — a emissão segue;
    // se o saldo viesse da leitura leve (sem pagamentos) era recusado.
    const issued = await issueInvoiceForJob(prisma as never, "j-race", log);
    expect(issued.docId).toBe("44");
    // e a ordem é garantida: claim estritamente antes da 2ª leitura
    const claimOrder = updateMany.mock.invocationCallOrder[0];
    const secondReadOrder = findUnique.mock.invocationCallOrder[1];
    expect(claimOrder).toBeLessThan(secondReadOrder);
  });
});

describe("corrida da remoção de pagamento (revisão — cobertura)", () => {
  it("pagamento removido antes do claim não conta — emissão recusada", async () => {
    // a leitura leve ainda vê o pagamento de 50 €, mas ele é removido antes
    // do claim; a leitura pós-claim já o não tem — se a emissão usasse a
    // primeira, certificava 50 € que não existem.
    const findUnique = vi
      .fn()
      .mockResolvedValueOnce({
        id: "j-rm",
        invoiceDocId: null,
        jobCode: "REP-RM",
      })
      .mockResolvedValueOnce({
        customer: { ...CUSTOMER },
        depositAmount: 0,
        payments: [], // removido entretanto
      });
    const prisma = fakePrisma({
      job: {
        findUnique,
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      jobPart: { findMany: vi.fn(async () => []) },
      jobRepair: {
        findMany: vi.fn(async () => [{ repairName: "R", price: 50 }]),
      },
    });
    fetchSpy.mockImplementation(() => jsonRes(200, {}));
    await expect(
      issueInvoiceForJob(prisma as never, "j-rm", log)
    ).rejects.toMatchObject({
      code: "INVOICE_BALANCE_DUE",
      details: expect.objectContaining({ amountDue: "50.00" }),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
