export type InvoicingProviderId = "invoicexpress" | "moloni" | "vendus";

export type DocumentKind = "FR" | "FS" | "FT" | "NC";

/** Pedido de nota de crédito: só a seleção de linhas e o motivo — preços,
 * impostos e isenções são sempre re-derivados do original no servidor. */
export interface CreateCreditNoteInput {
  idempotencyKey?: string;
  lines: { lineIndex: number; quantity: number }[];
  reason: string;
  reference: string;
}

export interface CreditNoteSummary {
  createdAt: string;
  externalId: string | null;
  issuanceId: string;
  lines: { lineIndex: number; quantity: number }[];
  number: string | null;
  reference: string;
  state: string;
}

export interface CreditNoteListResult {
  creditedByLine: { lineIndex: number; quantity: number }[];
  creditNotes: CreditNoteSummary[];
}

export interface ProviderCapabilities {
  customers: boolean;
  /** Tipos de documento suportados pelo serviço ligado. */
  documentKinds?: DocumentKind[];
  /** true quando a criação já emite o documento final fiscal. */
  finalOnCreate?: boolean;
  /** O serviço aplica o desconto do documento linha a linha (Moloni). */
  lineDiscounts?: boolean;
  modifiedSince: boolean;
  nativeIdempotency: boolean;
  sendEmail: boolean;
  stock: boolean;
  /** false quando não existe descarte seguro depois da criação. */
  supportsDiscard?: boolean;
}

export type ProviderErrorKind =
  | "validation"
  | "auth"
  | "not_found"
  | "network"
  | "ambiguous"
  | "provider";

export interface ProviderFieldError {
  field: string | null;
  message: string;
}

/**
 * Erro neutro de um fornecedor de faturação. A classificação nunca depende
 * de um status HTTP específico: há fornecedores (Moloni) que devolvem
 * validação com HTTP 200. `ambiguous=true` significa que o documento pode
 * ter sido criado e que uma repetição cega é proibida.
 */
export class ProviderError extends Error {
  readonly ambiguous: boolean;
  readonly conflict: boolean;
  readonly fields: ProviderFieldError[];
  readonly kind: ProviderErrorKind;
  /** Diagnóstico opcional do adaptador — nunca usado para classificar o erro. */
  readonly providerStatus?: number;
  readonly upstream?: unknown;

  constructor(input: {
    ambiguous?: boolean;
    conflict?: boolean;
    fields?: ProviderFieldError[];
    kind: ProviderErrorKind;
    message?: string;
    providerStatus?: number;
    upstream?: unknown;
  }) {
    super(input.message ?? input.kind);
    this.name = "ProviderError";
    this.ambiguous = input.ambiguous === true;
    this.conflict = input.conflict === true;
    this.fields = input.fields ?? [];
    this.kind = input.kind;
    this.providerStatus = input.providerStatus;
    this.upstream = input.upstream;
  }
}

export interface ExternalCustomer {
  code?: string | null;
  email?: string | null;
  externalId: string;
  name?: string | null;
  taxId?: string | null;
}

export interface ExternalTax {
  externalId: string;
  name: string;
  value: number | string;
}

export interface ExternalDocumentLine {
  description?: string | null;
  /** Desconto percentual da linha, quando o serviço de faturação o expõe. */
  discount?: number | string | null;
  itemCode?: string | null;
  quantity?: number | string | null;
  taxName?: string | null;
  taxRateValue?: number | null;
  unitPriceNet?: number | string | null;
}

export interface ExternalDocument {
  externalId: string;
  globalDiscount?: {
    value: number;
    valueType: "percentage" | "absolute";
  } | null;
  /** true quando o fornecedor devolveu um desconto numa forma irreconhecível. */
  hasUnrecognizedGlobalDiscount?: boolean;
  idempotencyKey?: string | null;
  kind: DocumentKind;
  lines?: ExternalDocumentLine[];
  netTotal?: number | string | null;
  number?: string | null;
  permalink?: string | null;
  reference?: string | null;
  state?: string | null;
  taxTotal?: number | string | null;
}

export type CreateInvoiceLineInput = {
  description: string;
  itemCode: string;
  /** Moloni usa artigos genéricos diferentes para serviço/produto. */
  lineType?: "service" | "product";
  quantity: number;
  /** Preço unitário sem imposto, em euros, já arredondado às 4 casas exigidas no documento. */
  unitPriceNet: number;
} & (
  | { taxExemptionCode: string; taxExternalId?: string }
  | { taxExemptionCode?: undefined; taxExternalId: string }
);

export interface InvoicePaymentInput {
  amount: number;
  method?: string;
}

export interface CreateInvoiceInput {
  customer: {
    code?: string;
    email?: string;
    name: string;
    taxId?: string;
  } | null;
  date: string;
  discount?: { value: number; valueType: "percentage" | "absolute" };
  documentTaxExemptionCode?: string;
  dueDate: string;
  idempotencyKey?: string;
  kind: DocumentKind;
  lines: CreateInvoiceLineInput[];
  observations?: string;
  payments: InvoicePaymentInput[];
  reference: string;
}

export interface UpsertCustomerInput {
  code?: string;
  email?: string;
  name: string;
  taxId?: string;
}

export interface ProviderConnectionResult {
  error?: "auth" | "network" | "provider";
  ok: boolean;
}

export interface InvoicingProvider {
  readonly capabilities: ProviderCapabilities;

  /** Nota de crédito sobre um documento emitido — opcional para adaptadores
   * de teste; a Cloud recusa serviços sem a capacidade. */
  createCreditNote?(
    originalExternalId: string,
    originalKind: DocumentKind,
    input: CreateCreditNoteInput
  ): Promise<{ document: ExternalDocument; issuanceId?: string }>;
  createCustomer(input: UpsertCustomerInput): Promise<ExternalCustomer>;

  createDocument(input: CreateInvoiceInput): Promise<ExternalDocument>;
  discardDraftDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument>;
  finalizeDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument>;

  findCustomerByCode(code: string): Promise<ExternalCustomer | null>;
  findDocumentsByReference(
    reference: string,
    kind: DocumentKind,
    idempotencyKey?: string
  ): Promise<ExternalDocument[]>;
  getDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument>;

  getDocumentPdf(
    externalId: string,
    kind: DocumentKind
  ): Promise<{ bytes?: Uint8Array; url?: string }>;
  listCreditNotes?(
    originalExternalId: string,
    originalKind: DocumentKind
  ): Promise<CreditNoteListResult>;

  listTaxes(): Promise<ExternalTax[]>;
  readonly provider: InvoicingProviderId;
  sendDocumentByEmail?(
    externalId: string,
    kind: DocumentKind,
    message: { body: string; email: string; subject: string }
  ): Promise<void>;
  settleDocument(
    externalId: string,
    kind: DocumentKind
  ): Promise<ExternalDocument>;

  testConnection(): Promise<ProviderConnectionResult>;
  updateCustomer(externalId: string, input: UpsertCustomerInput): Promise<void>;
}
