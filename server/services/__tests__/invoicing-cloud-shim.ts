import { vi } from "vitest";
import type {
  DocumentKind,
  ExternalCustomer,
  ExternalDocument,
} from "../invoicing/provider.js";

const LEGACY_HOST = "https://loja-fix.app.invoicexpress.com";
const LEGACY_KEY = "secret-api-key";
// O shim simula o InvoiceXpress — o IX nunca serve NCs como documento
// autónomo nestes caminhos, por isso o tipo é o restrito de emissão.
type IxDocumentKind = Exclude<DocumentKind, "NC">;
const DOC_PATHS: Record<IxDocumentKind, string> = {
  FR: "invoice_receipts",
  FS: "simplified_invoices",
  FT: "invoices",
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CUSTOMER_PATH_RE = /^\/invoicing\/customers\/([^/]+)$/;
const DOCUMENT_PATH_RE =
  /^\/invoicing\/documents\/(FR|FS|FT)\/([^/]+)(?:\/(discard|email|finalize|pdf|settle))?$/;
const TRAILING_S_RE = /s$/;

type Operation =
  | "connection"
  | "createCustomer"
  | "createDocument"
  | "email"
  | "findCustomer"
  | "getDocument"
  | "listDocuments"
  | "state"
  | "taxes"
  | "updateCustomer";

interface TranslatedRequest {
  body?: string;
  kind?: IxDocumentKind;
  method: string;
  operation: Operation;
  url: string;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function legacyUrl(path: string, alwaysQuestionMark = false): string {
  const separator = alwaysQuestionMark || !path.includes("?") ? "?" : "&";
  return `${LEGACY_HOST}${path}${separator}api_key=${encodeURIComponent(LEGACY_KEY)}`;
}

function ixDate(iso: unknown): unknown {
  if (typeof iso !== "string" || !ISO_DATE_RE.test(iso)) {
    return iso;
  }
  const [year, month, day] = iso.split("-");
  return `${day}/${month}/${year}`;
}

function parseBody(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== "string") {
    return {};
  }
  return (JSON.parse(init.body) as Record<string, unknown>) ?? {};
}

function translate(url: string, init?: RequestInit): TranslatedRequest | null {
  const path = new URL(url).pathname;
  const query = new URL(url).searchParams;
  const method = init?.method ?? "GET";
  const body = parseBody(init);

  if (path === "/shops/invoicing-connection") {
    return { method, operation: "connection", url };
  }
  if (path === "/invoicing/taxes") {
    return { method, operation: "taxes", url: legacyUrl("/taxes.json") };
  }
  if (path === "/invoicing/customers/find") {
    return {
      method: "GET",
      operation: "findCustomer",
      url: legacyUrl(
        `/clients/find-by-code.json?client_code=${encodeURIComponent(String(body.code ?? ""))}`
      ),
    };
  }
  if (path === "/invoicing/customers" && method === "POST") {
    return {
      body: JSON.stringify({
        client: {
          code: body.code,
          email: body.email,
          fiscal_id: body.taxId,
          name: body.name,
        },
      }),
      method: "POST",
      operation: "createCustomer",
      url: legacyUrl("/clients.json"),
    };
  }
  const customerMatch = path.match(CUSTOMER_PATH_RE);
  if (customerMatch && method === "PUT") {
    return {
      body: JSON.stringify({
        client: {
          email: body.email,
          fiscal_id: body.taxId,
          name: body.name,
        },
      }),
      method: "PUT",
      operation: "updateCustomer",
      url: legacyUrl(`/clients/${customerMatch[1]}.json`),
    };
  }
  if (path === "/invoicing/documents" && method === "POST") {
    const kind = (body.kind ?? "FS") as IxDocumentKind;
    const customer = asObject(body.customer);
    const lines = Array.isArray(body.lines) ? body.lines : [];
    return {
      body: JSON.stringify({
        invoice: {
          client: customer
            ? {
                code: customer.code,
                email: customer.email,
                fiscal_id: customer.taxId,
                name: customer.name,
              }
            : { code: "CF", name: "Consumidor final" },
          date: ixDate(body.date),
          due_date: ixDate(body.dueDate),
          items: lines.map((line) => {
            const row = asObject(line) ?? {};
            return {
              code: row.itemCode,
              description: row.description,
              name: row.itemCode,
              quantity: row.quantity,
              tax: { name: row.taxExternalId },
              ...(row.taxExemptionCode
                ? { tax_exemption: row.taxExemptionCode }
                : {}),
              unit_price: Number(row.unitPriceNet ?? 0).toFixed(4),
            };
          }),
          observations: body.observations || undefined,
          reference: body.reference,
          ...(asObject(body.discount)
            ? {
                global_discount: {
                  value: asObject(body.discount)?.value,
                  value_type: asObject(body.discount)?.valueType,
                },
              }
            : {}),
          tax_exemption: body.documentTaxExemptionCode,
        },
        proprietary_uid: body.idempotencyKey,
      }),
      kind,
      method: "POST",
      operation: "createDocument",
      url: legacyUrl(`/${DOC_PATHS[kind]}.json`),
    };
  }
  if (path === "/invoicing/documents" && method === "GET") {
    const kind = (query.get("kind") ?? "FS") as IxDocumentKind;
    return {
      kind,
      method: "GET",
      operation: "listDocuments",
      url: legacyUrl(`/${DOC_PATHS[kind]}.json?per_page=50&page=1`),
    };
  }
  const documentMatch = path.match(DOCUMENT_PATH_RE);
  if (documentMatch) {
    const kind = documentMatch[1] as IxDocumentKind;
    const id = documentMatch[2];
    const action = documentMatch[3];
    const docPath = DOC_PATHS[kind];
    if (!action) {
      return {
        kind,
        method: "GET",
        operation: "getDocument",
        url: legacyUrl(`/${docPath}/${id}.json`),
      };
    }
    if (action === "email") {
      return {
        body: JSON.stringify({
          message: {
            body: body.body,
            client: { email: body.email, save: "0" },
            subject: body.subject,
          },
        }),
        kind,
        method: "PUT",
        operation: "email",
        url: legacyUrl(`/${docPath}/${id}/email-document.json`),
      };
    }
    if (action === "finalize" || action === "settle" || action === "discard") {
      let state = "deleted";
      if (action === "finalize") {
        state = "finalized";
      } else if (action === "settle") {
        state = "settled";
      }
      return {
        body: JSON.stringify({ invoice: { state } }),
        kind,
        method: "PUT",
        operation: "state",
        url: legacyUrl(`/${docPath}/${id}/change-state.json`),
      };
    }
  }
  return null;
}

function normalizeCustomer(raw: unknown): ExternalCustomer {
  const row = asObject(raw) ?? {};
  return {
    code: typeof row.code === "string" ? row.code : null,
    email: typeof row.email === "string" ? row.email : null,
    externalId: row.id == null ? "" : String(row.id),
    name: typeof row.name === "string" ? row.name : null,
    taxId: typeof row.fiscal_id === "string" ? row.fiscal_id : null,
  };
}

function normalizeDocument(
  rawInput: unknown,
  kind: IxDocumentKind
): ExternalDocument {
  const raw = asObject(rawInput) ?? {};
  const discount = asObject(raw.global_discount);
  const valueType = discount?.value_type;
  const validDiscount =
    discount &&
    (valueType === "percentage" || valueType === "absolute") &&
    typeof discount.value === "number"
      ? { value: discount.value, valueType }
      : null;
  const doc: ExternalDocument = {
    externalId: raw.id == null ? "" : String(raw.id),
    hasUnrecognizedGlobalDiscount: Boolean(discount && !validDiscount),
    kind,
  };
  if (raw.global_discount !== undefined) {
    doc.globalDiscount = validDiscount as ExternalDocument["globalDiscount"];
  }
  if (raw.proprietary_uid !== undefined) {
    doc.idempotencyKey = (raw.proprietary_uid as string | null) ?? null;
  }
  if (Array.isArray(raw.items)) {
    doc.lines = raw.items.map((item) => {
      const line = asObject(item) ?? {};
      const tax = asObject(line.tax);
      return {
        itemCode: line.name == null ? null : String(line.name),
        quantity: line.quantity as number | string | null,
        taxName: (tax?.name as string | null) ?? null,
        taxRateValue:
          typeof tax?.value === "number" ? (tax.value as number) : null,
        unitPriceNet: line.unit_price as number | string | null,
      };
    });
  }
  if (raw.before_taxes !== undefined) {
    doc.netTotal = raw.before_taxes as number | string | null;
  }
  if (raw.inverted_sequence_number !== undefined) {
    doc.number = (raw.inverted_sequence_number as string | null) ?? null;
  }
  if (raw.permalink !== undefined) {
    doc.permalink = (raw.permalink as string | null) ?? null;
  }
  if (raw.reference !== undefined) {
    doc.reference = (raw.reference as string | null) ?? null;
  }
  if (raw.state !== undefined) {
    doc.state = (raw.state as string | null) ?? null;
  }
  if (raw.taxes !== undefined) {
    doc.taxTotal = raw.taxes as number | string | null;
  }
  return doc;
}

function parseLegacyFields(
  body: unknown
): Array<{ field: string | null; message: string }> {
  const errors = asObject(body)?.errors;
  if (!errors) {
    return [];
  }
  if (typeof errors === "string") {
    return [{ field: null, message: errors }];
  }
  if (Array.isArray(errors)) {
    return errors.map((error) => {
      if (typeof error === "string") {
        return { field: null, message: error };
      }
      const row = asObject(error) ?? {};
      return {
        field: (row.field as string) ?? (row.param as string) ?? null,
        message: String(row.message ?? row.error ?? JSON.stringify(row)),
      };
    });
  }
  if (typeof errors === "object") {
    return Object.entries(errors).flatMap(([field, value]) =>
      (Array.isArray(value) ? value : [value]).map((message) => ({
        field,
        message: String(message),
      }))
    );
  }
  return [];
}

function cloudError(status: number, body: unknown): object {
  let kind = "provider";
  if (status === 401 || status === 403) {
    kind = "auth";
  } else if (status === 404) {
    kind = "not_found";
  } else if (status === 422) {
    kind = "validation";
  } else if (status >= 500) {
    kind = "ambiguous";
  }
  const errorsText = String(asObject(body)?.errors ?? "").toLowerCase();
  return {
    error: {
      ambiguous: status >= 500,
      code: "INVOICING_PROVIDER_FAILED",
      conflict:
        status === 409 || (status === 422 && errorsText.includes("uid")),
      fields: parseLegacyFields(body),
      kind,
    },
  };
}

function response(status: number, body: object): Response {
  return {
    json: () => Promise.resolve(body),
    ok: status >= 200 && status < 300,
    status,
  } as Response;
}

function documentFromBody(body: unknown, kind: IxDocumentKind): unknown {
  const row = asObject(body) ?? {};
  const singular = DOC_PATHS[kind].replace(TRAILING_S_RE, "");
  return row.document ?? row[singular] ?? row.invoice ?? row;
}

async function transformResponse(
  req: TranslatedRequest,
  res: Response
): Promise<Response> {
  const body = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) {
    if (req.operation === "findCustomer" && res.status === 404) {
      return response(200, { customer: null });
    }
    return response(res.status, cloudError(res.status, body));
  }
  switch (req.operation) {
    case "taxes": {
      const taxes = Array.isArray(asObject(body)?.taxes)
        ? (asObject(body)?.taxes as unknown[])
        : [];
      return response(200, {
        taxes: taxes.flatMap((tax) => {
          const row = asObject(tax) ?? {};
          if (row.value === undefined) {
            return [];
          }
          return [
            {
              externalId: String(row.name ?? ""),
              name: String(row.name ?? ""),
              value: row.value ?? 0,
            },
          ];
        }),
      });
    }
    case "findCustomer":
      return response(200, {
        customer: asObject(body)?.client
          ? normalizeCustomer(asObject(body)?.client)
          : null,
      });
    case "createCustomer":
      return response(200, {
        customer: normalizeCustomer(asObject(body)?.client),
      });
    case "updateCustomer":
    case "email":
      return response(200, { ok: true });
    case "createDocument":
    case "getDocument":
    case "state":
      return response(200, {
        document: normalizeDocument(
          documentFromBody(body, req.kind ?? "FS"),
          req.kind ?? "FS"
        ),
      });
    case "listDocuments": {
      const kind = req.kind ?? "FS";
      const rows = asObject(body)?.[DOC_PATHS[kind]];
      return response(200, {
        documents: Array.isArray(rows)
          ? rows.map((row) => normalizeDocument(row, kind))
          : [],
      });
    }
    case "connection":
      return response(200, {});
    default:
      return response(500, {
        error: { code: "INVOICING_PROVIDER_FAILED", kind: "provider" },
      });
  }
}

export function installInvoicingCloudShim(fetchSpy: unknown): void {
  const legacyFetch = fetchSpy as (
    url: string,
    init?: RequestInit
  ) => Promise<Response>;
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const req = translate(String(input), init);
    if (!req) {
      return response(500, {
        error: { code: "INVOICING_PROVIDER_FAILED", kind: "provider" },
      });
    }
    if (req.operation === "connection") {
      return response(200, {
        account: "loja-fix",
        accountKey: "loja-fix",
        capabilities: { customers: true, sendEmail: true },
        provider: "invoicexpress",
        status: "connected",
      });
    }
    const legacyResponse = await legacyFetch(req.url, {
      ...(req.body === undefined ? {} : { body: req.body }),
      headers: { "content-type": "application/json" },
      method: req.method,
    });
    return await transformResponse(req, legacyResponse);
  });
}
