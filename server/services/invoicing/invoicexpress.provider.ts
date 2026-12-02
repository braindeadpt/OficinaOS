import { assertNotDemoMode } from "../../lib/demo.js";
import type {
  CreateInvoiceInput,
  DocumentKind,
  ExternalCustomer,
  ExternalDocument,
  ExternalDocumentLine,
  ExternalTax,
  InvoicingProvider,
  ProviderConnectionResult,
  ProviderErrorKind,
  ProviderFieldError,
  UpsertCustomerInput,
} from "./provider.js";
import { ProviderError } from "./provider.js";

interface InvoiceXpressConfig {
  account: string;
  apiKey: string;
}

interface IxDocument {
  before_taxes?: number | string | null;
  global_discount?: { value?: unknown; value_type?: unknown } | null;
  id?: number;
  inverted_sequence_number?: string | null;
  items?: Array<{
    name?: unknown;
    quantity?: unknown;
    tax?: { name?: string | null; value?: number | null } | null;
    unit_price?: unknown;
  }>;
  permalink?: string | null;
  proprietary_uid?: string | null;
  reference?: string | null;
  state?: string;
  taxes?: number | string | null;
}

interface IxClient {
  code?: string;
  email?: string;
  fiscal_id?: string;
  id?: number;
  name?: string;
}

/** Erro do InvoiceXpress em formato legível — campo + mensagem do provider. */
export type IxFieldError = ProviderFieldError;

/** O 422 da v2 traz `errors` como array de objetos ou texto livre — extrai
 * campo e mensagem para a UI mostrar algo útil em vez de um código seco. */
export function parseIxErrors(body: unknown): IxFieldError[] {
  const errors = (body as Record<string, unknown> | null)?.errors;
  if (!errors) {
    return [];
  }
  if (typeof errors === "string") {
    return [{ field: null, message: errors }];
  }
  if (Array.isArray(errors)) {
    return errors.map((e) => {
      if (typeof e === "string") {
        return { field: null, message: e };
      }
      const obj = e as Record<string, unknown>;
      return {
        field: (obj.field as string) ?? (obj.param as string) ?? null,
        message: String(obj.message ?? obj.error ?? JSON.stringify(obj)),
      };
    });
  }
  if (typeof errors === "object") {
    // formato mapa campo → mensagem/lista
    return Object.entries(errors as Record<string, unknown>).flatMap(
      ([field, v]) =>
        (Array.isArray(v) ? v : [v]).map((m) => ({
          field,
          message: String(m),
        }))
    );
  }
  return [];
}

/** true quando TODOS os erros são do campo email — o único caso em que a
 * emissão pode prosseguir (repete-se sem o email) com aviso ao operador. */
const EMAIL_FREE_TEXT_RE = /e-?mail/i;

export function isOnlyEmailError(errors: IxFieldError[]): boolean {
  return (
    errors.length > 0 &&
    errors.every((e) => {
      if ((e.field ?? "").toLowerCase().includes("email")) {
        return true;
      }
      // Erros de texto livre (sem campo): a mensagem tem de ser claramente
      // do email — o .every garante que não há outros erros misturados.
      return e.field == null && EMAIL_FREE_TEXT_RE.test(e.message);
    })
  );
}

/**
 * The API wraps responses in a key named after the singular document type
 * ("invoice_receipt", "simplified_invoice", "invoice") — not a generic
 * "invoice". `path` is like "/invoice_receipts.json" or
 * "/invoice_receipts/123/change-state.json".
 */
const TRAILING_S = /s$/;
const JSON_EXT = /\.json$/;

function docKey(path: string): string {
  const collection = path.split("/")[1]?.replace(JSON_EXT, "") ?? "";
  return collection.replace(TRAILING_S, "");
}

function isUidConflict(
  status: number,
  body: Record<string, unknown> | null
): boolean {
  return (
    status === 409 ||
    (status === 422 &&
      String(body?.errors ?? "")
        .toLowerCase()
        .includes("uid"))
  );
}

function providerErrorKindForStatus(status: number): ProviderErrorKind {
  if (status === 401 || status === 403) {
    return "auth";
  }
  if (status === 404) {
    return "not_found";
  }
  if (status === 422) {
    return "validation";
  }
  if (status >= 500) {
    return "ambiguous";
  }
  return "provider";
}

function providerFailure(
  status: number,
  body: Record<string, unknown> | null
): ProviderError {
  return new ProviderError({
    ambiguous: status >= 500 || undefined,
    conflict: isUidConflict(status, body),
    fields: parseIxErrors(body),
    kind: providerErrorKindForStatus(status),
    providerStatus: status,
    upstream: body?.errors,
  });
}

function normalizeDocumentLine(
  item: NonNullable<IxDocument["items"]>[number]
): ExternalDocumentLine {
  return {
    itemCode: item.name == null ? null : String(item.name),
    quantity: item.quantity as number | string | null,
    taxName: item.tax?.name ?? null,
    taxRateValue: typeof item.tax?.value === "number" ? item.tax.value : null,
    unitPriceNet: item.unit_price as number | string | null,
  };
}

function normalizeDocument(
  raw: IxDocument,
  kind: DocumentKind
): ExternalDocument {
  const discount = raw.global_discount;
  const valueType = discount?.value_type;
  const validDiscount =
    discount &&
    (valueType === "percentage" || valueType === "absolute") &&
    typeof discount.value === "number"
      ? {
          value: discount.value,
          valueType: valueType as "percentage" | "absolute",
        }
      : null;
  const normalized: ExternalDocument = {
    externalId: raw.id == null ? "" : String(raw.id),
    hasUnrecognizedGlobalDiscount: Boolean(discount && !validDiscount),
    kind,
  };
  copyPresentDocumentFields(raw, normalized, validDiscount);
  return normalized;
}

// Campos ausentes ficam ausentes: nas adoções o serviço junta respostas
// parciais por spread e um campo omitido não pode apagar o valor já lido.
function copyPresentDocumentFields(
  raw: IxDocument,
  normalized: ExternalDocument,
  validDiscount: ExternalDocument["globalDiscount"]
): void {
  if (raw.global_discount !== undefined) {
    normalized.globalDiscount = validDiscount;
  }
  if (raw.proprietary_uid !== undefined) {
    normalized.idempotencyKey = raw.proprietary_uid ?? null;
  }
  if (raw.items !== undefined) {
    normalized.lines = raw.items?.map(normalizeDocumentLine);
  }
  if (raw.before_taxes !== undefined) {
    normalized.netTotal = raw.before_taxes ?? null;
  }
  if (raw.inverted_sequence_number !== undefined) {
    normalized.number = raw.inverted_sequence_number ?? null;
  }
  if (raw.permalink !== undefined) {
    normalized.permalink = raw.permalink ?? null;
  }
  if (raw.reference !== undefined) {
    normalized.reference = raw.reference ?? null;
  }
  if (raw.state !== undefined) {
    normalized.state = raw.state ?? null;
  }
  if (raw.taxes !== undefined) {
    normalized.taxTotal = raw.taxes ?? null;
  }
}

function normalizeCustomer(raw: IxClient): ExternalCustomer {
  return {
    code: raw.code ?? null,
    email: raw.email ?? null,
    externalId: raw.id == null ? "" : String(raw.id),
    name: raw.name ?? null,
    taxId: raw.fiscal_id ?? null,
  };
}

function isoDateToIxDate(date: string): string {
  const [year, month, day] = date.split("-");
  return `${day}/${month}/${year}`;
}

const DOC_PATHS: Record<DocumentKind, string> = {
  FR: "invoice_receipts",
  FS: "simplified_invoices",
  FT: "invoices",
};

export class InvoiceXpressProvider implements InvoicingProvider {
  readonly capabilities = {
    customers: true,
    modifiedSince: false,
    nativeIdempotency: true,
    sendEmail: true,
    stock: false,
  } as const;
  readonly provider = "invoicexpress" as const;

  private readonly account: string;
  private readonly apiKey: string;

  constructor(config: InvoiceXpressConfig) {
    this.account = config.account;
    this.apiKey = config.apiKey;
  }

  private url(path: string, alwaysQuestionMark = false): string {
    const separator = alwaysQuestionMark || !path.includes("?") ? "?" : "&";
    return `https://${this.account}.app.invoicexpress.com${path}${separator}api_key=${encodeURIComponent(this.apiKey)}`;
  }

  private async ixFetch(
    path: string,
    init: { method?: string; body?: unknown } = {}
  ): Promise<IxDocument> {
    assertNotDemoMode();
    const res = await fetch(this.url(path, true), {
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      headers: { "content-type": "application/json" },
      method: init.method ?? "GET",
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (!res) {
      // Timeout/rede: resultado ambíguo — o provider pode ter criado o doc.
      throw new ProviderError({ ambiguous: true, kind: "network" });
    }
    const body = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!res.ok) {
      // 5xx: o provider pode ter gravado o documento antes de falhar —
      // resultado ambíguo, nunca se repete às cegas.
      throw providerFailure(res.status, body);
    }
    return (
      ((body?.[docKey(path)] ?? body?.invoice ?? body) as IxDocument) ?? {}
    );
  }

  private async ixRaw(
    path: string,
    init: { method?: string; body?: unknown } = {}
  ): Promise<{ status: number; body: Record<string, unknown> | null }> {
    assertNotDemoMode();
    const res = await fetch(this.url(path), {
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      headers: { "content-type": "application/json" },
      method: init.method ?? "GET",
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (!res) {
      throw new ProviderError({ ambiguous: true, kind: "network" });
    }
    const body = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    return { body, status: res.status };
  }

  async testConnection(): Promise<ProviderConnectionResult> {
    try {
      assertNotDemoMode();
      const res = await fetch(
        `https://${this.account}.app.invoicexpress.com/clients.json?per_page=1&api_key=${encodeURIComponent(this.apiKey)}`,
        { signal: AbortSignal.timeout(10_000) }
      );
      if (res.status >= 200 && res.status < 300) {
        return { ok: true };
      }
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        return { error: "auth", ok: false };
      }
      return { error: "provider", ok: false };
    } catch {
      return { error: "network", ok: false };
    }
  }

  async listTaxes(): Promise<ExternalTax[]> {
    let res: { status: number; body: Record<string, unknown> | null };
    try {
      res = await this.ixRaw("/taxes.json");
    } catch (err) {
      // Esta leitura acontece antes de criar qualquer rascunho: mesmo um
      // timeout é uma falha normal, nunca uma «emissão ambígua».
      if (err instanceof ProviderError) {
        throw new ProviderError({
          ambiguous: false,
          conflict: err.conflict,
          fields: err.fields,
          kind: err.kind,
          providerStatus: err.providerStatus,
          upstream: err.upstream,
        });
      }
      throw err;
    }
    if (res.status !== 200) {
      throw new ProviderError({
        kind: res.status === 401 || res.status === 403 ? "auth" : "provider",
        providerStatus: res.status,
      });
    }
    const taxes = Array.isArray(res.body?.taxes) ? res.body.taxes : [];
    return taxes.flatMap((tax) => {
      const row = tax as { name?: string; value?: string | number };
      // Um imposto sem valor não pode ser aceite como 0 % — só um zero
      // explícito qualifica para as linhas M13. `null` mantém o comportamento
      // histórico de Number(null) === 0 na validação original.
      if (row.value === undefined) {
        return [];
      }
      return [
        {
          externalId: row.name ?? "",
          name: row.name ?? "",
          value: row.value ?? 0,
        },
      ];
    });
  }

  async findCustomerByCode(code: string): Promise<ExternalCustomer | null> {
    const found = await this.ixRaw(
      `/clients/find-by-code.json?client_code=${encodeURIComponent(code)}`
    );
    if (found.status === 404) {
      return null;
    }
    if (found.status !== 200) {
      throw new ProviderError({
        kind:
          found.status === 401 || found.status === 403 ? "auth" : "provider",
        providerStatus: found.status,
      });
    }
    const client = (found.body?.client ?? null) as IxClient | null;
    return client ? normalizeCustomer(client) : null;
  }

  async createCustomer(input: UpsertCustomerInput): Promise<ExternalCustomer> {
    const created = await this.ixRaw("/clients.json", {
      body: {
        client: {
          code: input.code,
          email: input.email,
          fiscal_id: input.taxId,
          name: input.name,
        },
      },
      method: "POST",
    });
    if (created.status === 200 || created.status === 201) {
      const client = (created.body?.client ?? null) as IxClient | null;
      return (
        (client ? normalizeCustomer(client) : null) ?? {
          code: input.code ?? null,
          email: input.email ?? null,
          externalId: "",
          name: input.name,
          taxId: input.taxId ?? null,
        }
      );
    }
    throw providerFailure(created.status, created.body);
  }

  async updateCustomer(
    externalId: string,
    input: UpsertCustomerInput
  ): Promise<void> {
    const updated = await this.ixRaw(`/clients/${externalId}.json`, {
      body: {
        client: {
          // string vazia limpa o campo no provider — omitir (undefined)
          // conservava o valor antigo e cada emissão futura repetia GET+PUT.
          email: input.email,
          fiscal_id: input.taxId,
          name: input.name,
        },
      },
      method: "PUT",
    });
    if (updated.status === 200) {
      return;
    }
    throw providerFailure(updated.status, updated.body);
  }

  async createDocument(input: CreateInvoiceInput): Promise<ExternalDocument> {
    const docPath = DOC_PATHS[input.kind];
    const created = await this.ixFetch(`/${docPath}.json`, {
      body: {
        invoice: {
          client: input.customer
            ? {
                code: input.customer.code,
                email: input.customer.email,
                fiscal_id: input.customer.taxId,
                name: input.customer.name,
              }
            : { code: "CF", name: "Consumidor final" },
          date: isoDateToIxDate(input.date),
          due_date: isoDateToIxDate(input.dueDate),
          items: input.lines.map((line) => ({
            // No InvoiceXpress o campo `name` da linha é o código único do
            // artigo/serviço; a designação legível vai na descrição.
            name: line.itemCode,
            code: line.itemCode,
            description: line.description,
            quantity: line.quantity,
            tax: {
              name: line.taxExternalId,
            },
            ...(line.taxExemptionCode
              ? { tax_exemption: line.taxExemptionCode }
              : {}),
            unit_price: line.unitPriceNet.toFixed(4),
          })),
          observations: input.observations || undefined,
          reference: input.reference,
          // https://invoicexpress.com/api-v2/invoices/create/ — desconto
          // global sobre o documento (percentagem ou valor absoluto).
          ...(input.discount
            ? {
                global_discount: {
                  value: input.discount.value,
                  value_type: input.discount.valueType,
                },
              }
            : {}),
          // O InvoiceXpress v2 documenta o motivo de isenção ao nível do
          // documento. Num documento misto, as linhas normais mantêm a sua
          // taxa regional; o M13 identifica a operação em regime da margem.
          tax_exemption: input.documentTaxExemptionCode,
        },
        // Idempotência do lado do provider (API v2): um segundo documento
        // com o mesmo uid é recusado (409) — mesmo que o processo reinicie,
        // um retry nunca emite duas faturas. Documentado em
        // https://invoicexpress.com/api-v2/invoices/create
        proprietary_uid: input.idempotencyKey,
      },
      method: "POST",
    });
    try {
      return normalizeDocument(created, input.kind);
    } catch {
      // Um 2xx irreconhecível pode já ter criado o rascunho. Não se
      // finaliza nem se repete às cegas: a recuperação procura primeiro
      // pela chave/referência e adota o documento existente.
      throw new ProviderError({ ambiguous: true, kind: "ambiguous" });
    }
  }

  async findDocumentsByReference(
    reference: string,
    kind: DocumentKind,
    idempotencyKey?: string
  ): Promise<ExternalDocument[]> {
    const docPath = DOC_PATHS[kind];
    const matches: ExternalDocument[] = [];
    // O uid é único por loja mas a lista não tem filtro — páginas até
    // encontrar ou esgotar (cap generoso para não varrer o histórico todo).
    for (let page = 1; page <= 10; page += 1) {
      const res = await this.ixRaw(`/${docPath}.json?per_page=50&page=${page}`);
      if (res.status !== 200) {
        throw new Error(`provider list returned ${res.status}`);
      }
      const docs = (res.body?.[docPath] ?? []) as IxDocument[];
      const uidMatches =
        idempotencyKey === undefined
          ? []
          : docs.filter((doc) => doc.proprietary_uid === idempotencyKey);
      const referenceMatches = docs.filter(
        (doc) => doc.reference === reference && !uidMatches.includes(doc)
      );
      matches.push(
        ...[...uidMatches, ...referenceMatches].map((doc) =>
          normalizeDocument(doc, kind)
        )
      );
      if (matches.length > 0 || docs.length < 50) {
        return matches;
      }
    }
    // 10 páginas cheias sem encontrar o documento — a ausência não está
    // confirmada (pode haver mais páginas). Em modo estrito a recuperação
    // NÃO pode limpar a marca: trata como indeterminado.
    throw new Error("pagination cap reached before exhaustion");
  }

  async getDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument> {
    const docPath = DOC_PATHS[kind];
    return normalizeDocument(
      await this.ixFetch(`/${docPath}/${externalId}.json`),
      kind
    );
  }

  private async changeState(
    externalId: string,
    kind: DocumentKind,
    state: "deleted" | "finalized" | "settled"
  ): Promise<ExternalDocument> {
    const docPath = DOC_PATHS[kind];
    return normalizeDocument(
      await this.ixFetch(`/${docPath}/${externalId}/change-state.json`, {
        body: { invoice: { state } },
        method: "PUT",
      }),
      kind
    );
  }

  finalizeDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument> {
    return this.changeState(externalId, kind, "finalized");
  }

  settleDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument> {
    return this.changeState(externalId, kind, "settled");
  }

  discardDraftDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument> {
    return this.changeState(externalId, kind, "deleted");
  }

  /**
   * Pede o PDF ao InvoiceXpress na hora — assíncrono (202 enquanto gera,
   * repetir até 200). O `pdfUrl` é um link público temporário: usa-se para
   * descarregar os bytes e NUNCA é gravado nem devolvido ao cliente.
   * https://invoicexpress.com/api-v2/invoices/generate-pdf/
   */
  async getDocumentPdf(
    externalId: string,
    _kind: string
  ): Promise<{ bytes: Uint8Array }> {
    const path = `/api/pdf/${externalId}.json`;
    assertNotDemoMode();
    const deadline = Date.now() + 30_000;
    for (;;) {
      const res = await fetch(this.url(path, true), {
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 200) {
        const body = (await res.json().catch(() => null)) as {
          output?: { pdfUrl?: string };
        } | null;
        const pdfUrl = body?.output?.pdfUrl;
        if (!pdfUrl) {
          throw new ProviderError({ ambiguous: true, kind: "ambiguous" });
        }
        const pdf = await fetch(pdfUrl, {
          signal: AbortSignal.timeout(15_000),
        });
        if (!pdf.ok) {
          throw new ProviderError({
            kind: "provider",
            providerStatus: pdf.status,
          });
        }
        return { bytes: new Uint8Array(await pdf.arrayBuffer()) };
      }
      if (res.status !== 202) {
        throw providerFailure(
          res.status,
          (await res.json().catch(() => null)) as Record<string, unknown> | null
        );
      }
      if (Date.now() > deadline) {
        throw new ProviderError({ ambiguous: true, kind: "ambiguous" });
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }

  /**
   * Envia o documento por email via InvoiceXpress (`email-document`).
   * https://invoicexpress.com/api-v2/invoices/send-by-email/
   */
  async sendDocumentByEmail(
    externalId: string,
    kind: DocumentKind,
    message: { body: string; email: string; subject: string }
  ): Promise<void> {
    const docPath = DOC_PATHS[kind];
    await this.ixFetch(`/${docPath}/${externalId}/email-document.json`, {
      body: {
        message: {
          body: message.body,
          client: { email: message.email, save: "0" },
          subject: message.subject,
        },
      },
      method: "PUT",
    });
  }
}

export function createInvoiceXpressProvider(
  config: InvoiceXpressConfig
): InvoiceXpressProvider {
  return new InvoiceXpressProvider(config);
}
