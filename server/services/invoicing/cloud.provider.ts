import { AppError, isAppError } from "@shared/errors/app-error.js";
import {
  type InvoicingConfigStaleField,
  parseInvoicingConfigStaleFields,
} from "@shared/invoicing-config-stale.js";
import { cloudFetch, cloudFetchBytes } from "../cloud.service.js";
import type {
  CreateCreditNoteInput,
  CreateInvoiceInput,
  CreditNoteListResult,
  CreditNoteSummary,
  DocumentKind,
  ExternalCustomer,
  ExternalDocument,
  ExternalTax,
  InvoicingProvider,
  InvoicingProviderId,
  ProviderCapabilities,
  ProviderConnectionResult,
  ProviderErrorKind,
  ProviderFieldError,
  UpsertCustomerInput,
} from "./provider.js";
import { ProviderError } from "./provider.js";

const WRITE_TIMEOUT_MS = 45_000;
const DOCUMENT_WRITE_TIMEOUT_MS = 60_000;

type ConnectionStatus =
  | "connected"
  | "needs_company"
  | "needs_reauth"
  | "revoked"
  | "disconnected";

export interface CloudInvoicingConnection {
  account: string | null;
  accountKey: string | null;
  capabilities: ProviderCapabilities;
  provider: InvoicingProviderId;
  status: ConnectionStatus;
}

export interface CloudMoloniCompany {
  id: string;
  name: string;
}

export interface CloudMoloniOptions {
  documentSets: CloudMoloniCompany[];
  paymentMethods: CloudMoloniCompany[];
}

export interface CloudMoloniConfigCheck {
  ok: boolean;
  stale: InvoicingConfigStaleField[];
}

export interface CloudVendusOptions {
  account: { id: string; name: string | null };
  paymentMethods: {
    id: string;
    status: string | null;
    title: string | null;
    type: string | null;
  }[];
  registers: {
    id: string;
    mode: string | null;
    title: string | null;
    type: string | null;
  }[];
}

interface CloudErrorEnvelope {
  ambiguous?: unknown;
  code?: unknown;
  conflict?: unknown;
  fields?: unknown;
  kind?: unknown;
  references?: unknown;
}

const PROVIDER_ERROR_KINDS = new Set<ProviderErrorKind>([
  "validation",
  "auth",
  "not_found",
  "network",
  "ambiguous",
  "provider",
]);

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  customers: true,
  modifiedSince: false,
  nativeIdempotency: false,
  sendEmail: true,
  stock: false,
};

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function errorEnvelope(body: unknown): CloudErrorEnvelope | null {
  const error = asObject(asObject(body)?.error);
  return error as CloudErrorEnvelope | null;
}

function envelopeKind(envelope: CloudErrorEnvelope | null): ProviderErrorKind {
  const kind = envelope?.kind;
  return typeof kind === "string" &&
    PROVIDER_ERROR_KINDS.has(kind as ProviderErrorKind)
    ? (kind as ProviderErrorKind)
    : "provider";
}

function envelopeFields(
  envelope: CloudErrorEnvelope | null
): ProviderFieldError[] {
  if (!Array.isArray(envelope?.fields)) {
    return [];
  }
  return envelope.fields.flatMap((field) => {
    const row = asObject(field);
    if (!row || typeof row.message !== "string") {
      return [];
    }
    return [
      {
        field: typeof row.field === "string" ? row.field : null,
        message: row.message,
      },
    ];
  });
}

function envelopeReferences(envelope: CloudErrorEnvelope | null): string[] {
  return Array.isArray(envelope?.references)
    ? envelope.references.filter(
        (reference): reference is string => typeof reference === "string"
      )
    : [];
}

function providerErrorFromEnvelope(
  status: number,
  body: unknown,
  overrides: { ambiguous?: boolean; kind?: ProviderErrorKind } = {}
): ProviderError {
  const envelope = errorEnvelope(body);
  return new ProviderError({
    ambiguous: overrides.ambiguous ?? envelope?.ambiguous === true,
    conflict: envelope?.conflict === true,
    fields: envelopeFields(envelope),
    kind: overrides.kind ?? envelopeKind(envelope),
    providerStatus: status,
    upstream: envelope,
  });
}

function ambiguousProviderError(
  status?: number,
  body?: unknown
): ProviderError {
  return new ProviderError({
    ambiguous: true,
    kind: "ambiguous",
    providerStatus: status,
    upstream: body,
  });
}

function recoveryEnvelopeDetails(
  envelope: CloudErrorEnvelope | null
): Record<string, boolean> {
  return {
    ...(envelope?.ambiguous === true ? { ambiguous: true } : {}),
    ...(envelope?.conflict === true ? { conflict: true } : {}),
  };
}

function appErrorForCloudResponse(
  status: number,
  envelope: CloudErrorEnvelope | null
): AppError | null {
  const code = typeof envelope?.code === "string" ? envelope.code : null;
  const recoveryDetails = recoveryEnvelopeDetails(envelope);
  if (status === 401) {
    return new AppError("CLOUD_TOKEN_REJECTED");
  }
  if (
    status === 403 &&
    (code === "MODULE_NOT_ENTITLED" || code === "ACCOUNT_KIND_MODULE_DENIED")
  ) {
    return new AppError("CLOUD_MODULE_REQUIRED");
  }
  if (status === 503 && code === "MOLONI_NOT_CONFIGURED") {
    return new AppError("MOLONI_NOT_CONFIGURED");
  }
  if (status === 422 && code === "INVOICING_CONFIG_STALE") {
    const staleFields = parseInvoicingConfigStaleFields(
      Array.isArray(envelope?.fields)
        ? envelope.fields.map((field) => asObject(field)?.field)
        : null
    );
    if (staleFields && staleFields.length > 0) {
      return new AppError("INVOICING_CONFIG_STALE", { fields: staleFields });
    }
  }
  if (status !== 409) {
    return null;
  }
  if (code === "INVOICING_NOT_CONNECTED") {
    return new AppError("INVOICING_NOT_CONFIGURED");
  }
  if (code === "INVOICING_NEEDS_REAUTH") {
    return new AppError("INVOICING_NEEDS_REAUTH", recoveryDetails);
  }
  if (code === "INVOICING_PENDING_ISSUANCE") {
    return new AppError("INVOICING_PENDING_ISSUANCE", {
      ...recoveryDetails,
      references: envelopeReferences(envelope),
    });
  }
  if (code === "INVOICING_CAPABILITY_UNAVAILABLE") {
    return new AppError("INVOICING_CAPABILITY_UNAVAILABLE");
  }
  if (code === "INVOICING_DOCUMENT_DRAFT") {
    return new AppError("INVOICING_DOCUMENT_DRAFT");
  }
  return null;
}

function errorForCloudResponse(status: number, body: unknown): Error {
  const envelope = errorEnvelope(body);
  const code = typeof envelope?.code === "string" ? envelope.code : null;
  const appError = appErrorForCloudResponse(status, envelope);
  if (appError) {
    return appError;
  }
  if (status === 409) {
    return providerErrorFromEnvelope(status, body);
  }
  if (status === 429) {
    return new ProviderError({
      kind: "provider",
      message: "tenta dentro de um minuto",
      providerStatus: status,
      upstream: envelope,
    });
  }
  if (status === 504) {
    return providerErrorFromEnvelope(status, body, {
      ambiguous: true,
      kind: "ambiguous",
    });
  }
  if (status >= 500) {
    const explicitNonAmbiguousProviderFailure =
      status === 502 &&
      code === "INVOICING_PROVIDER_FAILED" &&
      envelope?.ambiguous === false;
    if (explicitNonAmbiguousProviderFailure) {
      return providerErrorFromEnvelope(status, body);
    }
    return envelope
      ? providerErrorFromEnvelope(status, body, { ambiguous: true })
      : ambiguousProviderError(status, body);
  }
  if (status === 400 && code === "INVALID_BODY") {
    return new ProviderError({
      fields: envelopeFields(envelope),
      kind: "validation",
      providerStatus: status,
      upstream: envelope,
    });
  }
  if (code === "INVOICING_PROVIDER_FAILED" || envelope?.kind) {
    return providerErrorFromEnvelope(status, body);
  }
  return new ProviderError({
    kind: "provider",
    providerStatus: status,
    upstream: body,
  });
}

function parseCapabilities(value: unknown): ProviderCapabilities {
  const row = asObject(value);
  return {
    ...(typeof row?.lineDiscounts === "boolean"
      ? { lineDiscounts: row.lineDiscounts }
      : {}),
    ...(Array.isArray(row?.documentKinds)
      ? {
          documentKinds: row.documentKinds.filter(
            (kind): kind is DocumentKind =>
              kind === "FR" || kind === "FS" || kind === "FT"
          ),
        }
      : {}),
    ...(typeof row?.finalOnCreate === "boolean"
      ? { finalOnCreate: row.finalOnCreate }
      : {}),
    customers: row?.customers === true,
    modifiedSince: row?.modifiedSince === true,
    nativeIdempotency: row?.nativeIdempotency === true,
    sendEmail: row?.sendEmail === true,
    stock: row?.stock === true,
    ...(typeof row?.supportsDiscard === "boolean"
      ? { supportsDiscard: row.supportsDiscard }
      : {}),
  };
}

function parseConnection(body: unknown): CloudInvoicingConnection {
  const row = asObject(body);
  const status = row?.status;
  const provider = row?.provider;
  if (
    !(
      row &&
      (status === "connected" ||
        status === "needs_company" ||
        status === "needs_reauth" ||
        status === "revoked" ||
        status === "disconnected")
    )
  ) {
    throw new ProviderError({ ambiguous: true, kind: "ambiguous" });
  }
  return {
    account: typeof row.account === "string" ? row.account : null,
    accountKey: typeof row.accountKey === "string" ? row.accountKey : null,
    capabilities: parseCapabilities(row.capabilities),
    provider:
      provider === "moloni" || provider === "vendus"
        ? provider
        : "invoicexpress",
    status,
  };
}

function parseNamedRows(value: unknown): CloudMoloniCompany[] {
  if (!Array.isArray(value)) {
    throw new Error("missing named rows");
  }
  return value.flatMap((item) => {
    const row = asObject(item);
    return row && typeof row.id === "string" && typeof row.name === "string"
      ? [{ id: row.id, name: row.name }]
      : [];
  });
}

function bytesToJson(bytes: Uint8Array | null): unknown {
  if (!bytes) {
    return null;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

export class CloudInvoicingProvider implements InvoicingProvider {
  private currentCapabilities: ProviderCapabilities = DEFAULT_CAPABILITIES;
  private currentProvider: InvoicingProviderId = "invoicexpress";

  private readonly config: { apiUrl: string; token: string };

  constructor(config: { apiUrl: string; token: string }) {
    this.config = config;
  }

  get capabilities(): ProviderCapabilities {
    return this.currentCapabilities;
  }

  get provider(): InvoicingProviderId {
    return this.currentProvider;
  }

  private async request<T>(
    path: string,
    init: {
      body?: unknown;
      method?: string;
      timeoutMs?: number;
    },
    parse: (body: unknown) => T
  ): Promise<T> {
    let res: Awaited<ReturnType<typeof cloudFetch>>;
    try {
      res = await cloudFetch(this.config.apiUrl, path, {
        ...init,
        token: this.config.token,
      });
    } catch (err) {
      if (isAppError(err)) {
        throw err;
      }
      throw new ProviderError({ ambiguous: true, kind: "network" });
    }
    if (!res.ok) {
      throw errorForCloudResponse(res.status, res.body);
    }
    if (!asObject(res.body)) {
      throw ambiguousProviderError(res.status, res.body);
    }
    try {
      return parse(res.body);
    } catch (err) {
      if (err instanceof ProviderError || isAppError(err)) {
        throw err;
      }
      throw ambiguousProviderError(res.status, res.body);
    }
  }

  async fetchConnection(): Promise<CloudInvoicingConnection> {
    const connection = await this.request(
      "/shops/invoicing-connection",
      {},
      parseConnection
    );
    this.currentCapabilities = connection.capabilities;
    this.currentProvider = connection.provider;
    return connection;
  }

  startMoloni(): Promise<{ authorizeUrl: string }> {
    return this.request(
      "/shops/invoicing/moloni/start",
      { method: "POST" },
      (body) => {
        const authorizeUrl = asObject(body)?.authorizeUrl;
        if (typeof authorizeUrl !== "string" || !authorizeUrl) {
          throw new Error("missing authorizeUrl");
        }
        return { authorizeUrl };
      }
    );
  }

  listMoloniCompanies(): Promise<CloudMoloniCompany[]> {
    return this.request("/shops/invoicing/moloni/companies", {}, (body) =>
      parseNamedRows(asObject(body)?.companies)
    );
  }

  listMoloniOptions(companyId: string): Promise<CloudMoloniOptions> {
    const query = new URLSearchParams({ companyId });
    return this.request(
      `/shops/invoicing/moloni/options?${query.toString()}`,
      {},
      (body) => {
        const row = asObject(body);
        return {
          documentSets: parseNamedRows(row?.documentSets),
          paymentMethods: parseNamedRows(row?.paymentMethods),
        };
      }
    );
  }

  checkMoloniConfig(taxId?: string): Promise<CloudMoloniConfigCheck> {
    const query = new URLSearchParams();
    if (taxId) {
      query.set("taxId", taxId);
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return this.request(
      `/shops/invoicing/moloni/config-check${suffix}`,
      {},
      (body) => {
        const row = asObject(body);
        const stale = parseInvoicingConfigStaleFields(row?.stale);
        if (typeof row?.ok !== "boolean" || stale === null) {
          throw new Error("invalid moloni config check");
        }
        return { ok: row.ok, stale };
      }
    );
  }

  async chooseMoloniCompany(input: {
    companyId: string;
    documentSetId: string;
    paymentMethodId: string;
  }): Promise<void> {
    await this.request(
      "/shops/invoicing/moloni/company",
      { body: input, method: "POST", timeoutMs: WRITE_TIMEOUT_MS },
      () => undefined
    );
  }

  listVendusOptions(apiKey: string): Promise<CloudVendusOptions> {
    return this.request(
      "/shops/invoicing-vendus-options",
      { body: { apiKey }, method: "POST", timeoutMs: WRITE_TIMEOUT_MS },
      (body) => {
        const row = asObject(body);
        const account = asObject(row?.account);
        if (
          !(
            account &&
            typeof account.id === "string" &&
            Array.isArray(row?.registers) &&
            Array.isArray(row?.paymentMethods)
          )
        ) {
          throw new Error("missing vendus options");
        }
        return row as unknown as CloudVendusOptions;
      }
    );
  }

  async testConnection(): Promise<ProviderConnectionResult> {
    try {
      const connection = await this.fetchConnection();
      return { ok: connection.status === "connected" };
    } catch (err) {
      if (err instanceof ProviderError && err.kind === "network") {
        return { error: "network", ok: false };
      }
      if (
        isAppError(err) &&
        (err.code === "CLOUD_TOKEN_REJECTED" ||
          err.code === "INVOICING_NOT_CONFIGURED")
      ) {
        return { error: "auth", ok: false };
      }
      return { error: "provider", ok: false };
    }
  }

  listTaxes(): Promise<ExternalTax[]> {
    return this.request("/invoicing/taxes", {}, (body) => {
      const taxes = asObject(body)?.taxes;
      if (!Array.isArray(taxes)) {
        throw new Error("missing taxes");
      }
      return taxes as ExternalTax[];
    });
  }

  findCustomerByCode(code: string): Promise<ExternalCustomer | null> {
    return this.request(
      "/invoicing/customers/find",
      { body: { code }, method: "POST" },
      (body) => (asObject(body)?.customer ?? null) as ExternalCustomer | null
    );
  }

  createCustomer(input: UpsertCustomerInput): Promise<ExternalCustomer> {
    return this.request(
      "/invoicing/customers",
      { body: input, method: "POST", timeoutMs: WRITE_TIMEOUT_MS },
      (body) => {
        const customer = asObject(body)?.customer;
        if (!customer) {
          throw new Error("missing customer");
        }
        return customer as ExternalCustomer;
      }
    );
  }

  async updateCustomer(
    externalId: string,
    input: UpsertCustomerInput
  ): Promise<void> {
    await this.request(
      `/invoicing/customers/${encodeURIComponent(externalId)}`,
      { body: input, method: "PUT", timeoutMs: WRITE_TIMEOUT_MS },
      () => undefined
    );
  }

  createDocument(input: CreateInvoiceInput): Promise<ExternalDocument> {
    return this.request(
      "/invoicing/documents",
      {
        body: {
          ...input,
          idempotencyKey: input.idempotencyKey ?? input.reference,
        },
        method: "POST",
        timeoutMs: DOCUMENT_WRITE_TIMEOUT_MS,
      },
      (body) => {
        const document = asObject(body)?.document;
        if (!document) {
          throw new Error("missing document");
        }
        return document as ExternalDocument;
      }
    );
  }

  findDocumentsByReference(
    reference: string,
    kind: DocumentKind,
    idempotencyKey?: string
  ): Promise<ExternalDocument[]> {
    const query = new URLSearchParams({ kind, reference });
    if (idempotencyKey) {
      query.set("idempotencyKey", idempotencyKey);
    }
    return this.request(
      `/invoicing/documents?${query.toString()}`,
      {},
      (body) => {
        const documents = asObject(body)?.documents;
        if (!Array.isArray(documents)) {
          throw new Error("missing documents");
        }
        return documents as ExternalDocument[];
      }
    );
  }

  getDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument> {
    return this.request(
      `/invoicing/documents/${kind}/${encodeURIComponent(externalId)}`,
      {},
      (body) => {
        const document = asObject(body)?.document;
        if (!document) {
          throw new Error("missing document");
        }
        return document as ExternalDocument;
      }
    );
  }

  private changeDocumentState(
    externalId: string,
    kind: DocumentKind,
    action: "discard" | "finalize" | "settle"
  ): Promise<ExternalDocument> {
    return this.request(
      `/invoicing/documents/${kind}/${encodeURIComponent(externalId)}/${action}`,
      {
        method: "POST",
        ...(action === "discard"
          ? {}
          : { timeoutMs: DOCUMENT_WRITE_TIMEOUT_MS }),
      },
      (body) => {
        const document = asObject(body)?.document;
        if (!document) {
          throw new Error("missing document");
        }
        return document as ExternalDocument;
      }
    );
  }

  finalizeDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument> {
    return this.changeDocumentState(externalId, kind, "finalize");
  }

  settleDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument> {
    return this.changeDocumentState(externalId, kind, "settle");
  }

  discardDraftDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument> {
    return this.changeDocumentState(externalId, kind, "discard");
  }

  async getDocumentPdf(
    externalId: string,
    kind: DocumentKind
  ): Promise<{ bytes: Uint8Array }> {
    let res: Awaited<ReturnType<typeof cloudFetchBytes>>;
    try {
      res = await cloudFetchBytes(
        this.config.apiUrl,
        `/invoicing/documents/${kind}/${encodeURIComponent(externalId)}/pdf`,
        { timeoutMs: WRITE_TIMEOUT_MS, token: this.config.token }
      );
    } catch (err) {
      if (isAppError(err)) {
        throw err;
      }
      throw new ProviderError({ ambiguous: true, kind: "network" });
    }
    if (res.tooLarge) {
      throw new ProviderError({
        kind: "provider",
        message: "PDF exceeds the 20 MB response limit",
        providerStatus: res.status,
      });
    }
    if (!res.ok) {
      throw errorForCloudResponse(res.status, bytesToJson(res.bytes));
    }
    if (!(res.bytes && res.bytes.byteLength > 0)) {
      throw ambiguousProviderError(res.status, null);
    }
    return { bytes: res.bytes };
  }

  createCreditNote(
    originalExternalId: string,
    originalKind: DocumentKind,
    input: CreateCreditNoteInput
  ): Promise<{ document: ExternalDocument; issuanceId?: string }> {
    return this.request(
      `/invoicing/documents/${originalKind}/${encodeURIComponent(originalExternalId)}/credit-notes`,
      {
        body: {
          ...input,
          idempotencyKey: input.idempotencyKey ?? input.reference,
        },
        method: "POST",
        timeoutMs: DOCUMENT_WRITE_TIMEOUT_MS,
      },
      (body) => {
        const document = asObject(body)?.document;
        if (!document) {
          throw new Error("missing document");
        }
        const row = document as ExternalDocument & { issuanceId?: string };
        if (
          typeof row.externalId !== "string" ||
          row.externalId.trim().length === 0
        ) {
          throw new Error("missing credit note external id");
        }
        return { document: row, issuanceId: row.issuanceId };
      }
    );
  }

  listCreditNotes(
    originalExternalId: string,
    originalKind: DocumentKind
  ): Promise<CreditNoteListResult> {
    return this.request(
      `/invoicing/documents/${originalKind}/${encodeURIComponent(originalExternalId)}/credit-notes`,
      {},
      (body) => {
        const root = asObject(body);
        if (!(root && Array.isArray(root.creditNotes))) {
          throw new Error("missing credit notes");
        }
        if (!Array.isArray(root.creditedByLine)) {
          throw new Error("missing credited lines");
        }
        const creditedByLine = root.creditedByLine.map((entry) => {
          const row = asObject(entry);
          const lineIndex = row?.lineIndex;
          const quantity = row?.quantity;
          if (
            !(
              row &&
              typeof lineIndex === "number" &&
              Number.isInteger(lineIndex) &&
              lineIndex >= 0 &&
              typeof quantity === "number" &&
              Number.isFinite(quantity) &&
              quantity >= 0
            )
          ) {
            throw new Error("malformed credited line");
          }
          return { lineIndex, quantity };
        });
        return {
          creditNotes: root.creditNotes as CreditNoteSummary[],
          creditedByLine,
        };
      }
    );
  }

  async sendDocumentByEmail(
    externalId: string,
    kind: DocumentKind,
    message: { body: string; email: string; subject: string }
  ): Promise<void> {
    await this.request(
      `/invoicing/documents/${kind}/${encodeURIComponent(externalId)}/email`,
      { body: message, method: "POST", timeoutMs: WRITE_TIMEOUT_MS },
      () => undefined
    );
  }
}

export function createCloudInvoicingProvider(config: {
  apiUrl: string;
  token: string;
}): CloudInvoicingProvider {
  return new CloudInvoicingProvider(config);
}
