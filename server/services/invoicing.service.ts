import { createHash } from "node:crypto";
import { AuditAction, type PrismaClient } from "@generated/client";
import { AppError, isAppError } from "@shared/errors/app-error.js";
import {
  expectedInvoicingTaxName,
  MARGIN_EXEMPTION_CODE,
  MARGIN_EXEMPTION_MENTION,
  normalVatRatePercent,
  ZERO_RATED_TAX_NAME,
  ZERO_RATED_TAX_PREFERRED_NAMES,
} from "@shared/fiscal.js";
import type { FastifyBaseLogger } from "fastify";
import { resolveShopTimezone } from "../../shared/timezones";
import { getAppInstance } from "../jobs/app-registry.js";
import { decryptSecret } from "../lib/crypto.js";
import { isEmailConfigured, sendEmail } from "../lib/email.js";
import { customerOperationalSelect } from "../repositories/customer-select.js";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import type { DbClient } from "../repositories/types.js";
import { acquireInvoicingConfigLock } from "../utils/invoicing-config-lock.js";
import { ambiguousIssuingKeys, issuingKeys } from "../utils/issuing-claims.js";
import { logger } from "../utils/logger.js";
import { dayRange } from "../utils/time-range.js";
import { createAuditLog } from "./audit.service.js";
import type { CloudInvoicingProvider } from "./invoicing/cloud.provider.js";
import { getInvoicingProvider } from "./invoicing/factory.js";
import type {
  CreateInvoiceInput,
  CreateInvoiceLineInput,
  DocumentKind,
  ExternalCustomer,
  ExternalDocument,
  ExternalTax,
  InvoicePaymentInput,
  InvoicingProvider,
  ProviderFieldError,
} from "./invoicing/provider.js";
import { ProviderError } from "./invoicing/provider.js";
import { taxRatePercentFromName } from "./margin.service.js";

export type IxFieldError = ProviderFieldError;

/** Extrai campo e mensagem de erros de validação devolvidos pelo relay de
 * faturação — a UI mostra o campo útil em vez de um código seco. */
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

const EMAIL_FREE_TEXT_RE = /e-?mail/i;

/** true quando TODOS os erros são do campo email — o único caso em que a
 * emissão pode prosseguir (repete-se sem o email) com aviso ao operador. */
export function isOnlyEmailError(errors: IxFieldError[]): boolean {
  return (
    errors.length > 0 &&
    errors.every((e) => {
      if ((e.field ?? "").toLowerCase().includes("email")) {
        return true;
      }
      return e.field == null && EMAIL_FREE_TEXT_RE.test(e.message);
    })
  );
}

/**
 * Faturação (módulo Pro "invoicing") — emissão de documentos fiscais através
 * da Cloud OficinaOS. A Cloud guarda as credenciais cifradas, verifica o
 * entitlement no servidor e chama o fornecedor; a app nunca fala diretamente
 * com o fornecedor.
 *
 * Regra de documento: cliente com NIF → fatura-recibo (FR); sem NIF →
 * fatura simplificada (FS, "Consumidor final"). Preços da loja são finais
 * (IVA incluído) — o serviço calcula a base líquida e cada linha leva a
 * taxa externa explícita ou o motivo de isenção.
 */

export interface IssuedInvoice {
  /** Desconto lido do documento quando este foi ADOTADO pela recuperação:
   * `undefined` — emissão normal (vale o desconto do pedido); `null` —
   * adotado mas sem leitura possível (não gravar o desconto do pedido novo);
   * objeto — o desconto efetivo do documento no provider. */
  adoptedDiscount?: {
    value: number;
    valueType: "percentage" | "absolute";
  } | null;
  docId: string;
  docType: "FS" | "FR";
  /** T13: o provider recusou o email do cliente e a emissão prosseguiu sem
   * ele — o operador deve corrigi-lo na ficha. */
  emailRefused: boolean;
  number: string | null;
  permalink: string | null;
  /** FS liquidada no fornecedor (a FR nasce sempre liquidada). false =
   * a liquidação falhou e convém confirmar no backoffice do provider. */
  settled: boolean;
  /** true quando uma escrita de liquidação pode ter chegado ao fornecedor:
   * uma releitura «por pagar» não prova que já não há liquidação em curso. */
  settlementOutcomeUnknown: boolean;
  /** Percentagem de IVA usada nas linhas do documento (23 = 23%). */
  taxRate: number | null;
}

interface InvoiceLine {
  itemCode?: string | null;
  lineType?: "service" | "product";
  marginScheme?: boolean;
  name: string;
  quantity: number;
  taxName?: string;
  unitPriceGrossCents: number;
}

/** Preço unitário sem IVA exatamente como é serializado no documento. */
function netUnitPriceEuros(
  unitPriceGrossCents: number,
  ratePercent: number
): number {
  return (
    Math.round((unitPriceGrossCents / 100 / (1 + ratePercent / 100)) * 10_000) /
    10_000
  );
}

/** Total sem IVA do documento em cêntimos, truncado — o teto que o
 * fornecedor impõe a um desconto absoluto global. */
function invoiceNetTotalCents(
  lines: InvoiceLine[],
  normalRatePercent: number
): number {
  const euros = lines.reduce((sum, line) => {
    const rate = line.marginScheme ? 0 : normalRatePercent;
    return (
      sum + netUnitPriceEuros(line.unitPriceGrossCents, rate) * line.quantity
    );
  }, 0);
  return Math.max(0, Math.floor(euros * 100 + 0.000_001));
}

/** O desconto absoluto nunca pode exceder o total sem IVA. O valor truncado
 * é o mesmo na pré-visualização, no saldo, no payload e no valor persistido. */
function capDiscountToNetTotal(
  lines: InvoiceLine[],
  discount: IssueInvoiceOptions["discount"],
  normalRatePercent: number
): IssueInvoiceOptions["discount"] {
  if (!discount || discount.valueType !== "absolute") {
    return discount;
  }
  const requestedCents = Math.round(discount.value * 100);
  const cappedCents = Math.min(
    requestedCents,
    invoiceNetTotalCents(lines, normalRatePercent)
  );
  if (cappedCents <= 0) {
    return;
  }
  return { ...discount, value: cappedCents / 100 };
}

interface InvoiceCustomer {
  email?: string | null;
  id?: string;
  invoicingClientCode?: string | null;
  name: string;
  taxId?: string | null;
}

interface SettingsLike {
  cloudApiUrl: string | null;
  cloudShopTokenEncrypted: string | null;
  fiscalRegion?: string | null;
  invoicingEnabled: boolean;
  invoicingTaxExternalId?: string | null;
  invoicingTaxName: string;
}

const providerErrorCauses = new WeakMap<AppError, ProviderError>();

/** Lista fechada de campos de faturação que podem chegar ao browser.
 * A Cloud já envia os nomes normalizados; qualquer valor fora da lista é
 * metainformação desconhecida e passa a `other` — nunca se adivinha por
 * texto do fornecedor. */
const CLOSED_PROVIDER_FIELDS = new Set([
  "customer_name",
  "customer_tax_id",
  "customer_email",
  "customer_address",
  "customer_postal_code",
  "customer_country",
  "line_description",
  "line_price",
  "line_quantity",
  "line_tax",
  "discount",
  "document_date",
  "document_series",
  "other",
]);

function normalizeProviderField(field: string | null): string {
  const normalized = (field ?? "").trim().toLowerCase();
  return CLOSED_PROVIDER_FIELDS.has(normalized) ? normalized : "other";
}

/** Converte o erro neutro do adaptador no AppError estável. Os details que
 * chegam ao browser NUNCA trazem texto do fornecedor: nem o corpo upstream,
 * nem as mensagens de campo (podem ecoar nome/NIF/email do cliente), nem o
 * status HTTP — só `ambiguous`, `kind` e, na validação, os nomes de campo
 * normalizados da lista fechada. O diagnóstico no log fica-se pelo kind,
 * status e nomes originais dos campos — também sem mensagens nem upstream.
 * A causa completa fica no providerErrorCauses para a lógica interna. */
function legacyProviderError(err: unknown): unknown {
  if (!(err instanceof ProviderError)) {
    return err;
  }
  logger.warn(
    {
      fields: err.fields.map((f) => normalizeProviderField(f.field)),
      kind: err.kind,
      providerStatus: err.providerStatus ?? null,
    },
    "invoicing provider error"
  );
  const fields =
    err.kind === "validation" && err.fields.length > 0
      ? [...new Set(err.fields.map((f) => normalizeProviderField(f.field)))]
      : undefined;
  const appError = new AppError("INVOICING_PROVIDER_FAILED", {
    ambiguous: err.ambiguous || undefined,
    kind: err.kind,
    ...(fields ? { fields } : {}),
  });
  providerErrorCauses.set(appError, err);
  return appError;
}

function providerErrorCause(err: unknown): ProviderError | null {
  if (err instanceof ProviderError) {
    return err;
  }
  if (!(isAppError(err) && err.code === "INVOICING_PROVIDER_FAILED")) {
    return null;
  }
  return providerErrorCauses.get(err) ?? null;
}

async function callProvider<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw legacyProviderError(err);
  }
}

/** Leitura de configuração para operações sobre documentos já emitidos
 * (notas de crédito): a mesma carga da emissão, sem nada específico de
 * criação. Exportada em nome próprio para o serviço de NCs. */
export function loadCreditNoteProviderConfig(
  prisma: PrismaClient
): Promise<{ provider: InvoicingProvider }> {
  return loadInvoicingConfig(prisma);
}

async function loadInvoicingConfig(
  prisma: PrismaClient,
  options: { preservePreCreateAmbiguity?: boolean } = {}
): Promise<{
  cloudApiUrl: string;
  cloudCredentialFingerprint: string;
  cloudInvoicingAccountKey: string | null;
  cloudInvoicingProvider: string | null;
  provider: InvoicingProvider;
  ratePercent: number;
  taxExternalId: string;
  taxName: string;
}> {
  const settings = (await getOrCreateShopSettings(
    prisma
  )) as unknown as SettingsLike;
  if (!settings.invoicingEnabled) {
    throw new AppError("INVOICING_NOT_CONFIGURED");
  }
  if (!(settings.cloudApiUrl && settings.cloudShopTokenEncrypted)) {
    throw new AppError("CLOUD_NOT_PAIRED");
  }
  const token = decryptSecret(settings.cloudShopTokenEncrypted);
  if (!token) {
    throw new AppError("CLOUD_NOT_PAIRED");
  }
  const provider = getInvoicingProvider({
    apiUrl: settings.cloudApiUrl,
    token,
  });
  // Lida uma vez por emissão: as capacidades ficam no provider e a Cloud é
  // quem enforce o módulo Pro (403), não a cache local de entitlements.
  let cloudInvoicingAccountKey: string | null = null;
  let cloudInvoicingProvider: string | null = null;
  if (hasConnectionProbe(provider)) {
    let connection: Awaited<ReturnType<typeof provider.fetchConnection>>;
    try {
      connection = await callProvider(() => provider.fetchConnection());
    } catch (err) {
      preCreateProviderFailure(
        err,
        options.preservePreCreateAmbiguity === true
      );
    }
    if (!(connection.status === "connected" && connection.accountKey)) {
      throw new AppError("INVOICING_NOT_CONFIGURED");
    }
    cloudInvoicingAccountKey = connection.accountKey;
    cloudInvoicingProvider = connection.provider;
  }
  const configuredExternalId = norm(settings.invoicingTaxExternalId);
  const legacyTaxName = expectedInvoicingTaxName(
    settings.fiscalRegion,
    settings.invoicingTaxName
  );
  const taxExternalId =
    configuredExternalId ||
    (provider.provider === "moloni" ? "" : legacyTaxName);
  return {
    cloudApiUrl: settings.cloudApiUrl,
    cloudCredentialFingerprint: cloudCredentialFingerprint(token),
    cloudInvoicingAccountKey,
    cloudInvoicingProvider,
    provider,
    ratePercent: normalVatRatePercent(settings.fiscalRegion),
    taxExternalId,
    taxName: configuredExternalId
      ? norm(settings.invoicingTaxName) || taxExternalId
      : legacyTaxName,
  };
}

type InvoicingConfigSnapshot = Awaited<ReturnType<typeof loadInvoicingConfig>>;

function cloudCredentialFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function hasConnectionProbe(
  provider: InvoicingProvider
): provider is InvoicingProvider &
  Pick<CloudInvoicingProvider, "fetchConnection"> {
  return (
    typeof (provider as { fetchConnection?: unknown }).fetchConnection ===
    "function"
  );
}

function preCreateProviderFailure(
  err: unknown,
  preserveAmbiguity = false
): never {
  // Uma emissão nova sem qualquer sinal de tentativa anterior não pode ter
  // criado documento: até uma falha de rede aqui é definitiva. Com evidência
  // de tentativa anterior/recuperação, a mesma falha continua desconhecida.
  if (preserveAmbiguity) {
    throw err;
  }
  if (
    isAppError(err) &&
    err.code === "INVOICING_PROVIDER_FAILED" &&
    err.details?.ambiguous === true
  ) {
    throw new AppError("INVOICING_PROVIDER_FAILED", {
      ...err.details,
      ambiguous: false,
    });
  }
  throw err;
}

async function assertSnapshotConnectionCurrent(
  provider: InvoicingProvider,
  snapshot: InvoicingConfigSnapshot | undefined,
  preserveAmbiguity = false
): Promise<void> {
  if (!(snapshot && hasConnectionProbe(provider))) {
    return;
  }
  let connection: Awaited<ReturnType<typeof provider.fetchConnection>>;
  try {
    connection = await callProvider(() => provider.fetchConnection());
  } catch (err) {
    preCreateProviderFailure(err, preserveAmbiguity);
  }
  if (
    connection.status !== "connected" ||
    connection.accountKey !== snapshot.cloudInvoicingAccountKey ||
    connection.provider !== snapshot.cloudInvoicingProvider
  ) {
    throw new AppError("INVOICING_NOT_CONFIGURED");
  }
}

function assertCloudPairingCurrent(
  settings: {
    cloudApiUrl: string | null;
    cloudShopTokenEncrypted: string | null;
  },
  snapshot?: InvoicingConfigSnapshot
): void {
  if (!(settings.cloudApiUrl && settings.cloudShopTokenEncrypted)) {
    throw new AppError("CLOUD_NOT_PAIRED");
  }
  const token = decryptSecret(settings.cloudShopTokenEncrypted);
  if (!token) {
    throw new AppError("CLOUD_NOT_PAIRED");
  }
  if (
    snapshot &&
    (settings.cloudApiUrl !== snapshot.cloudApiUrl ||
      cloudCredentialFingerprint(token) !== snapshot.cloudCredentialFingerprint)
  ) {
    throw new AppError("CLOUD_NOT_PAIRED");
  }
}

function assertInvoicingEnabled(settings: {
  invoicingEnabled?: unknown;
}): void {
  if (!settings.invoicingEnabled) {
    throw new AppError("INVOICING_NOT_CONFIGURED");
  }
}

/** Revalidação imediatamente antes de atravessar a fronteira de escrita
 * fiscal. O snapshot continua a fixar a empresa/imposto; esta leitura só
 * confirma que a autorização local e a ligação não foram substituídas durante
 * as leituras externas da operação. */
async function assertInvoicingWriteAuthorization(
  prisma: PrismaClient,
  provider: InvoicingProvider,
  snapshot: InvoicingConfigSnapshot,
  options: { ambiguousOnFailure?: boolean; preserveAmbiguity?: boolean } = {}
): Promise<void> {
  try {
    const settings = await getOrCreateShopSettings(prisma);
    assertInvoicingEnabled(settings);
    assertCloudPairingCurrent(settings, snapshot);
    await assertSnapshotConnectionCurrent(
      provider,
      snapshot,
      options.preserveAmbiguity === true
    );
  } catch (err) {
    if (options.ambiguousOnFailure === true) {
      if (isAppError(err) && err.code === "INVOICING_OUTCOME_UNKNOWN") {
        throw err;
      }
      throw new AppError("INVOICING_OUTCOME_UNKNOWN", {
        phase: "authorization",
      });
    }
    throw err;
  }
}

/** Adquire o mutex partilhado com as alterações de configuração e só o
 * devolve depois da escrita fiscal começar/terminar no chamador. Assim, uma
 * desativação que ganhe o mutex primeiro é sempre vista pela validação; uma
 * escrita que já esteja dentro do mutex começou antes da desativação. */
async function acquireInvoicingWriteAuthorization(
  prisma: PrismaClient,
  provider: InvoicingProvider,
  snapshot: InvoicingConfigSnapshot,
  options: { ambiguousOnFailure?: boolean; preserveAmbiguity?: boolean } = {}
): Promise<() => void> {
  const release = await acquireInvoicingConfigLock();
  try {
    await assertInvoicingWriteAuthorization(
      prisma,
      provider,
      snapshot,
      options
    );
    return release;
  } catch (err) {
    release();
    throw err;
  }
}

async function withInvoicingWriteGuard<T>(
  acquireGuard: () => Promise<() => void>,
  write: () => Promise<T>
): Promise<T> {
  const release = await acquireGuard();
  try {
    return await write();
  } finally {
    release();
  }
}

// A data fiscal de emissão é a do dia civil da loja, não a do fuso do
// processo — um contentor em UTC emitia com a data errada perto da
// meia-noite de Lisboa.
function toIsoDateString(d: Date, tz: string): string {
  return dayRange(tz, d).date;
}

const norm = (v: string | null | undefined): string => (v ?? "").trim();

/**
 * Antes de emitir confirma-se que a conta tem o imposto normal da região
 * fiscal. Sem esta validação o fornecedor aplicava o imposto por omissão
 * quando o nome não existia — uma fatura fiscalmente errada saía como se
 * estivesse certa. A emissão falha fechada, antes de criar qualquer rascunho.
 */
/** O imposto de 0 % escolhe-se pelo VALOR na lista da conta — há contas
 * que lhe chamam «Isento», não «IVA0». Preferência: «Isento», depois
 * «IVA0», depois o primeiro imposto com 0 %. */
function pickZeroRatedTaxName(taxes: ExternalTax[]): string | null {
  const zeroRated = taxes.filter((tax) => {
    const value = Number(tax.value);
    return Number.isFinite(value) && Math.abs(value) < 0.001;
  });
  for (const preferred of ZERO_RATED_TAX_PREFERRED_NAMES) {
    const hit = zeroRated.find(
      (tax) => norm(tax.name).toLowerCase() === preferred.toLowerCase()
    );
    if (hit) {
      return norm(hit.name);
    }
  }
  return zeroRated[0] ? norm(zeroRated[0].name) : null;
}

async function assertRegionalTaxExists(
  provider: InvoicingProvider,
  taxExternalId: string,
  taxName: string,
  ratePercent: number,
  requireZeroRated = false
): Promise<string | null> {
  const taxes = await callProvider(() => provider.listTaxes());
  const externalId = norm(taxExternalId);
  const byExternalId = taxes.find(
    (tax) => norm(tax.externalId).toLowerCase() === externalId.toLowerCase()
  );
  // O fallback por nome existe para configurações InvoiceXpress antigas, em
  // que ainda não havia id externo gravado. No Moloni o id é a identidade.
  const found =
    byExternalId ??
    (provider.provider === "invoicexpress"
      ? taxes.find(
          (tax) =>
            norm(tax.name).toLowerCase() ===
            (norm(taxName) || externalId).toLowerCase()
        )
      : undefined);
  const value = Number(found?.value);
  if (
    !(found && Number.isFinite(value) && Math.abs(value - ratePercent) < 0.001)
  ) {
    throw new AppError("INVOICING_REGION_TAX_MISSING", {
      taxName: norm(taxName) || externalId,
    });
  }
  if (!(requireZeroRated && provider.provider === "invoicexpress")) {
    return null;
  }
  const zeroRated = pickZeroRatedTaxName(taxes);
  if (!zeroRated) {
    throw new AppError("INVOICING_REGION_TAX_MISSING", {
      context: "zero",
      taxName: "0 % (Isento)",
    });
  }
  return zeroRated;
}

/**
 * T5 — o cliente OFX-<id> no fornecedor tem de refletir os dados atuais
 * da app: sem este passo, mudar o nome na app e faturar de novo emitia o
 * documento com o nome ANTIGO (os dados do documento são ignorados quando
 * o cliente já existe pelo código). Exceção AT: se o NIF mudou depois de
 * já haver documentos, não se altera lá — recusa-se a emissão com erro
 * claro. «Consumidor final» nunca é tocado.
 */
const GENERIC_NIF = "999999990";

/** Uma emissão encalhada (crash a meio) deixa de bloquear passado este tempo. */
const ISSUING_LOCK_TTL_MS = 5 * 60 * 1000;
const MAX_CLIENT_SUFFIX = 20;

interface ProbeOutcome {
  action: "use" | "next-suffix";
  code: string;
  emailRefused?: boolean;
}

function isValidationProviderFailure(err: unknown): boolean {
  return providerErrorCause(err)?.kind === "validation";
}

/** Na primeira tentativa não existe documento fiscal por confirmar: uma
 * falha na sincronização do cliente é definitiva para a emissão. Numa
 * emissão já em recuperação pode existir documento por confirmar — o
 * resultado mantém-se desconhecido. */
function customerSyncFailure(
  err: unknown,
  log: FastifyBaseLogger,
  recoveryRetry: boolean
): never {
  const cause = providerErrorCause(err);
  if (!cause) {
    // Erros internos (BD, etc.) não são falhas do fornecedor — propagam-se.
    throw err;
  }
  // O diagnóstico fica só no log do servidor e sem conteúdo do fornecedor:
  // upstream/fields podem ecoar dados do cliente e nunca são registados
  // nem enviados — o browser só precisa do código estável e da fase.
  // Aplica-se a TODAS as falhas do fornecedor nesta fase, ambíguas ou não.
  log.warn(
    {
      ambiguous: isAmbiguousProviderFailure(err),
      kind: cause.kind,
      providerStatus: cause.providerStatus ?? null,
      recoveryRetry,
    },
    "customer sync failed before document create — treating as definitive"
  );
  // Quando já pode existir documento fiscal por resolver — retry de uma
  // emissão em recuperação, ou um rascunho encontrado no pré-voo — o
  // resultado é desconhecido (como no comportamento original) e a emissão
  // fica bloqueada para recuperação. Caso contrário não existe documento:
  // a falha é definitiva e o retry é imediato.
  const appError = new AppError(
    recoveryRetry ? "INVOICING_OUTCOME_UNKNOWN" : "INVOICING_PROVIDER_FAILED",
    { phase: "customer_sync" }
  );
  providerErrorCauses.set(appError, cause);
  throw appError;
}

function providerFieldErrors(err: unknown): IxFieldError[] {
  const cause = providerErrorCause(err);
  if (cause) {
    return cause.fields;
  }
  return [];
}

/** Atualiza os dados de contacto (e o NIF, só quando gravável) se divergem. */
async function updateCustomerIfStale(
  provider: InvoicingProvider,
  remote: ExternalCustomer,
  customer: InvoiceCustomer,
  nifToWrite: string | undefined
): Promise<{ emailRefused: boolean }> {
  const stale =
    norm(remote.name) !== norm(customer.name) ||
    norm(remote.email) !== norm(customer.email) ||
    nifToWrite !== undefined;
  if (!stale) {
    return { emailRefused: false };
  }
  const update = (withEmail: boolean) =>
    callProvider(() =>
      provider.updateCustomer(remote.externalId, {
        // string vazia limpa o campo no provider — omitir (undefined)
        // conservava o valor antigo e cada emissão futura repetia procura+update.
        email: withEmail ? norm(customer.email) : undefined,
        name: customer.name,
        taxId: nifToWrite,
      })
    );
  try {
    await update(true);
    return { emailRefused: false };
  } catch (err) {
    // T13: se o provider recusa SÓ o email, repete sem ele — a emissão
    // prossegue e o operador é avisado para corrigir o email na ficha.
    if (isValidationProviderFailure(err)) {
      const fieldErrors = providerFieldErrors(err);
      if (isOnlyEmailError(fieldErrors)) {
        await update(false);
        return { emailRefused: true };
      }
    }
    throw err;
  }
}

async function createProviderCustomer(
  provider: InvoicingProvider,
  code: string,
  customer: InvoiceCustomer,
  localNif: string
): Promise<{ emailRefused: boolean }> {
  const create = (includeEmail: boolean) =>
    callProvider(() =>
      provider.createCustomer({
        code,
        email: includeEmail ? norm(customer.email) : undefined,
        name: customer.name,
        taxId: localNif,
      })
    );
  try {
    await create(true);
    return { emailRefused: false };
  } catch (err) {
    // T13: o email recusado na criação da ficha não pode impedir a emissão —
    // repete sem email e avisa o operador para corrigir a ficha.
    if (
      isValidationProviderFailure(err) &&
      isOnlyEmailError(providerFieldErrors(err)) &&
      norm(customer.email)
    ) {
      await create(false);
      return { emailRefused: true };
    }
    throw err;
  }
}

/**
 * Sonda um código candidato e decide: usar este cliente, ou subir para o
 * sufixo seguinte (NIF real divergente — nunca se altera o NIF de uma
 * entidade com documentos, o SAF-T ficaria inconsistente).
 */
async function probeCandidate(
  provider: InvoicingProvider,
  code: string,
  baseCode: string,
  customer: InvoiceCustomer,
  localNif: string
): Promise<ProbeOutcome> {
  const remote = await callProvider(() => provider.findCustomerByCode(code));
  if (!remote) {
    // Não existe neste código. Um código sufixado é criado explicitamente
    // com os dados completos (o base fica para a criação automática).
    if (code !== baseCode) {
      const createdCustomer = await createProviderCustomer(
        provider,
        code,
        customer,
        localNif
      );
      return {
        action: "use",
        code,
        emailRefused: createdCustomer.emailRefused,
      };
    }
    return { action: "use", code };
  }
  if (!remote.externalId) {
    return { action: "use", code };
  }
  const remoteNif = norm(remote.taxId);
  const nifWritable = remoteNif === "" || remoteNif === GENERIC_NIF;
  if (!(nifWritable || remoteNif === localNif)) {
    return { action: "next-suffix", code: nextSuffixCode(baseCode, code) };
  }
  const nifToWrite =
    nifWritable && remoteNif !== localNif ? localNif : undefined;
  const { emailRefused } = await updateCustomerIfStale(
    provider,
    remote,
    customer,
    nifToWrite
  );
  return { action: "use", code, emailRefused };
}

/**
 * Regra do NIF (faturação certificada): NUNCA se altera o NIF de uma
 * entidade que já tem documentos — o SAF-T ficaria inconsistente. Em vez
 * disso:
 *  - NIF remoto vazio ou genérico (999999990) → atualiza-o;
 *  - NIF real diferente → cria-se um cliente NOVO com código sufixado
 *    (OFX-<id>-2, -3, …) e o NIF atual; esse código fica guardado na app
 *    (invoicingClientCode) e é usado nesta e nas próximas emissões.
 * «Consumidor final» nunca é tocado.
 *
 * Devolve o código de cliente a usar no documento.
 */
async function syncInvoicingCustomer(
  prisma: PrismaClient,
  provider: InvoicingProvider,
  customer: InvoiceCustomer
): Promise<{ code: string; emailRefused: boolean }> {
  const baseCode = customer.id ? `OFX-${customer.id}` : "CF";
  if (!(customer.id && customer.taxId?.trim())) {
    return { code: baseCode, emailRefused: false };
  }
  const localNif = norm(customer.taxId);

  // O código base é sondado sempre primeiro: se o NIF lá voltou a bater
  // certo (correção seguida de reversão), retoma-se o base em vez de
  // acumular sufixos até ao teto — e a marca na app é limpa.
  const baseOutcome = await probeCandidate(
    provider,
    baseCode,
    baseCode,
    customer,
    localNif
  );
  if (baseOutcome.action === "use") {
    await persistInvoicingCustomerCode(prisma, customer, baseCode, baseCode);
    return { code: baseCode, emailRefused: baseOutcome.emailRefused === true };
  }
  // O base tem um NIF real diferente — segue-se a cadeia de sufixos DESDE
  // o primeiro: cada código guarda o NIF com que foi criado, e voltar a um
  // NIF anterior reutiliza o cliente que já o tem em vez de criar outro.
  let code = baseOutcome.code;

  for (let attempt = 0; attempt < MAX_CLIENT_SUFFIX; attempt += 1) {
    const outcome = await probeCandidate(
      provider,
      code,
      baseCode,
      customer,
      localNif
    );
    if (outcome.action === "use") {
      await persistInvoicingCustomerCode(
        prisma,
        customer,
        outcome.code,
        baseCode
      );
      return {
        code: outcome.code,
        emailRefused: outcome.emailRefused === true,
      };
    }
    code = outcome.code;
  }
  throw new AppError("INVOICING_PROVIDER_FAILED", {
    detail: "too many client code suffixes",
  });
}

const SUFFIX_RE = /-(\d+)$/;

/** OFX-<id> → OFX-<id>-2 → OFX-<id>-3 … */
function nextSuffixCode(baseCode: string, current: string): string {
  if (current === baseCode) {
    return `${baseCode}-2`;
  }
  const m = current.match(SUFFIX_RE);
  const n = m ? Number.parseInt(m[1], 10) + 1 : 2;
  return `${baseCode}-${n}`;
}

/** Guarda o código em uso no cliente da app — ou limpa-o ao voltar ao base. */
async function persistInvoicingCustomerCode(
  prisma: PrismaClient,
  customer: InvoiceCustomer,
  code: string,
  baseCode: string
): Promise<void> {
  if (!customer.id) {
    return;
  }
  const next = code === baseCode ? null : code;
  if ((customer.invoicingClientCode ?? null) === next) {
    return;
  }
  try {
    await prisma.customer.update({
      data: { invoicingClientCode: next },
      where: { id: customer.id },
    });
  } catch {
    // Não fatal — na pior das hipóteses a próxima emissão re-faz a procura.
  }
}

/**
 * Recuperação de emissão ambígua: procura no tipo de documento um doc com
 * a chave idempotente ou com a referência única da OficinaOS. A pesquisa
 * usa só o método neutro do fornecedor; quem não tem idempotência nativa
 * (Moloni) fica dependente da referência, como exigido.
 */
async function findIssuedDocument(
  provider: InvoicingProvider,
  kind: DocumentKind,
  idempotencyKey: string,
  reference: string,
  strict = false
): Promise<ExternalDocument | null> {
  try {
    const docs = await callProvider(() =>
      provider.findDocumentsByReference(reference, kind, idempotencyKey)
    );
    return docs.find((doc) => doc.externalId) ?? null;
  } catch (err) {
    if (strict) {
      throw err;
    }
    return null;
  }
}

/**
 * Cobrança completa antes de faturar — tudo em cêntimos para não flutuar.
 * A FR/FS certifica o total do documento; com saldo em falta a emissão é
 * recusada com o valor que falta receber.
 */
function assertNoBalanceDue(
  totalCents: number,
  depositCents: number,
  paidCents: number
): void {
  const dueCents = totalCents - depositCents - paidCents;
  // 1 cêntimo de tolerância — alinhado com a criação da venda (±0,01 € por
  // arredondamento float) e com os resíduos de parcelas fracionárias; um
  // cêntimo nunca é subfacturação real.
  if (dueCents > 1) {
    throw new AppError("INVOICE_BALANCE_DUE", {
      amountDue: (dueCents / 100).toFixed(2),
    });
  }
}

function lineDiscountFromDocument(
  reread: ExternalDocument,
  originalGrossTotal: number
): NonNullable<IssuedInvoice["adoptedDiscount"]> | null {
  const rows = reread.lines ?? [];
  const lineDiscounts = rows
    .map((line) =>
      line.discount === null ||
      line.discount === undefined ||
      line.discount === ""
        ? Number.NaN
        : Number(line.discount)
    )
    .filter((value) => Number.isFinite(value));
  const first = lineDiscounts[0];
  if (
    rows.length > 0 &&
    first !== undefined &&
    lineDiscounts.length === rows.length &&
    lineDiscounts.every((value) => Math.abs(value - first) <= 0.0001)
  ) {
    return { value: first, valueType: "percentage" };
  }
  const beforeTaxes = Number(reread.netTotal ?? Number.NaN);
  const taxes = Number(reread.taxTotal ?? Number.NaN);
  if (!(Number.isFinite(beforeTaxes) && Number.isFinite(taxes))) {
    return null;
  }
  const reduction = originalGrossTotal - (beforeTaxes + taxes);
  if (reduction < -0.011) {
    return null;
  }
  // Persiste a redução efetiva no total final, não uma percentagem inferida
  // do rácio líquido — essa percentagem ficava deslocada pelo arredondamento.
  return {
    value: Math.max(0, Math.round(reduction * 100) / 100),
    valueType: "absolute",
  };
}

/** Relê o documento adotado e extrai o desconto que ele realmente tem.
 * `null` = leitura impossível — proíbe gravar o desconto do pedido novo
 * como se pertencesse ao documento. */
function originalGrossTotalFromLines(lines?: InvoiceLine[]): number {
  return (
    (lines ?? []).reduce(
      (sum, line) => sum + line.unitPriceGrossCents * line.quantity,
      0
    ) / 100
  );
}

async function readAdoptedDiscount(
  provider: InvoicingProvider,
  kind: DocumentKind,
  docId: string,
  log: FastifyBaseLogger,
  originalGrossTotal: number
): Promise<IssuedInvoice["adoptedDiscount"]> {
  try {
    // A releitura acontece segundos depois do finalize — uma falha aqui é
    // quase sempre transitória; uma repetição cobre o caso comum.
    let reread: ExternalDocument;
    try {
      reread = await callProvider(() => provider.getDocument(docId, kind));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 400));
      reread = await callProvider(() => provider.getDocument(docId, kind));
    }
    if (reread.globalDiscount) {
      return reread.globalDiscount;
    }
    const usesLineDiscounts =
      provider.capabilities.lineDiscounts ?? provider.provider === "moloni";
    if (usesLineDiscounts) {
      const lineDiscount = lineDiscountFromDocument(reread, originalGrossTotal);
      if (lineDiscount) {
        return lineDiscount;
      }
    }
    if (!reread.hasUnrecognizedGlobalDiscount) {
      // Campo ausente NÃO é prova de ausência de desconto: confirma-se
      // pelos totais — se o total líquido bate com a soma das linhas, não
      // há desconto nenhum; caso contrário a leitura é inconclusiva e a
      // adoção fica ambígua em vez de gravar zero às cegas.
      const beforeTaxes = Number(reread.netTotal ?? Number.NaN);
      const itemsSum = (reread.lines ?? []).reduce(
        (sum, item) =>
          sum + Number(item.unitPriceNet ?? 0) * Number(item.quantity ?? 0),
        0
      );
      if (
        Number.isFinite(beforeTaxes) &&
        (reread.lines ?? []).length > 0 &&
        Math.abs(beforeTaxes - itemsSum) <= 0.011
      ) {
        return { value: 0, valueType: "absolute" };
      }
    }
    // campo presente mas forma irreconhecível — não se pode confirmar
    return null;
  } catch (err) {
    // Gravar zero seria contabilidade errada — o documento PODE ter
    // desconto. Falha como ambíguo: o retry volta a adotar e a reler.
    log.warn(
      { docId, err },
      "adopted invoice re-read failed — discount unknown"
    );
    throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
  }
}

/** T13: se o provider recusar só o email do cliente no create, repete sem
 * o email e emite na mesma — uma validação não é ambígua, o documento não
 * chegou a existir. A chave idempotente torna a repetição segura quando o
 * fornecedor a suporta; a recuperação por referência cobre os restantes. */
async function createWithEmailRetry({
  createCall,
  hasEmail,
  log,
  reference,
}: {
  createCall: (includeEmail?: boolean) => Promise<ExternalDocument>;
  hasEmail: boolean;
  log: FastifyBaseLogger;
  reference: string;
}): Promise<{ created: ExternalDocument; emailRefused: boolean }> {
  try {
    return { created: await createCall(), emailRefused: false };
  } catch (firstErr) {
    const cause = providerErrorCause(firstErr);
    const emailOnly =
      hasEmail &&
      cause?.kind === "validation" &&
      !cause.ambiguous &&
      cause.fields.length > 0 &&
      isOnlyEmailError(cause.fields);
    if (!emailOnly) {
      throw firstErr;
    }
    log.warn(
      { reference },
      "fornecedor recusou o email no create — repetição sem email"
    );
    return { created: await createCall(false), emailRefused: true };
  }
}

interface SettlementAttempt {
  outcomeUnknown: boolean;
  settled: boolean;
}

async function settleDocumentAndConfirm(
  provider: InvoicingProvider,
  kind: DocumentKind,
  docId: string,
  beforeWrite?: () => Promise<() => void>
): Promise<SettlementAttempt> {
  let writeErr: unknown = null;
  let settledDocument: ExternalDocument | null = null;
  const releaseWriteGuard = await beforeWrite?.();
  try {
    settledDocument = await callProvider(() =>
      provider.settleDocument(docId, kind)
    );
  } catch (err) {
    writeErr = err;
  } finally {
    releaseWriteGuard?.();
  }
  if (settledDocument?.state === "settled") {
    return { outcomeUnknown: false, settled: true };
  }
  // Uma rejeição definitiva prova que o estado não foi alterado; timeout,
  // 5xx ou uma resposta de sucesso sem estado exigem confirmação por releitura.
  const definitelyRejected = Boolean(
    writeErr && !isAmbiguousProviderFailure(writeErr)
  );
  try {
    const reread = await callProvider(() => provider.getDocument(docId, kind));
    if (reread.state === "settled") {
      return { outcomeUnknown: false, settled: true };
    }
    return { outcomeUnknown: !definitelyRejected, settled: false };
  } catch {
    return { outcomeUnknown: !definitelyRejected, settled: false };
  }
}

/** Uma recusa de autorização acontece antes da fronteira de escrita. Nesse
 * caso o documento finalizado existe e deve ficar ligado como liquidável;
 * «incógnito» reserva-se para chamadas que podem ter chegado ao serviço. */
async function settleDocumentAndConfirmWhenAuthorized(
  provider: InvoicingProvider,
  kind: DocumentKind,
  docId: string,
  log: FastifyBaseLogger,
  beforeWrite?: () => Promise<() => void>
): Promise<SettlementAttempt> {
  try {
    return await settleDocumentAndConfirm(provider, kind, docId, beforeWrite);
  } catch (err) {
    log.warn(
      { docId, err },
      "settlement write refused before dispatch — keeping it retryable"
    );
    return { outcomeUnknown: false, settled: false };
  }
}

/** Um create 2xx sem estado não prova que o documento nasceu rascunho. Antes
 * da finalização relê-se o documento: só uma leitura positiva de rascunho
 * permite tratar a finalização desta tentativa como prova para liquidar. */
async function readCreatedDocumentState(
  provider: InvoicingProvider,
  kind: DocumentKind,
  docId: string,
  created: ExternalDocument,
  log: FastifyBaseLogger
): Promise<ExternalDocument> {
  if (kind !== "FS" || created.state != null) {
    return created;
  }
  const reread = await callProvider(() =>
    provider.getDocument(docId, kind)
  ).catch(() => null);
  if (!reread) {
    log.warn(
      { docId },
      "create response omitted the document state and the reread was inconclusive"
    );
    return created;
  }
  return { ...created, ...reread };
}

async function settlementForCreatedDocument(input: {
  alreadyFinal: boolean;
  beforeWrite: () => Promise<() => void>;
  created: ExternalDocument;
  docId: string;
  finalized: ExternalDocument;
  kind: DocumentKind;
  log: FastifyBaseLogger;
  provider: InvoicingProvider;
}): Promise<SettlementAttempt> {
  if (input.kind !== "FS") {
    return { outcomeUnknown: false, settled: true };
  }
  if (
    input.finalized.state === "settled" ||
    input.created.state === "settled"
  ) {
    return { outcomeUnknown: false, settled: true };
  }
  // Só uma transição observada de rascunho para final nesta tentativa prova
  // que não existe uma liquidação anterior em curso. Um replay já final pode
  // ter passado por essa escrita antes do crash; nunca se repete às cegas.
  const finalizedByThisAttempt =
    !input.alreadyFinal && input.created.state === "draft";
  if (!finalizedByThisAttempt) {
    input.log.warn(
      { docId: input.docId, state: input.created.state ?? null },
      "FS replayed already final — settlement left read-only"
    );
    return { outcomeUnknown: true, settled: false };
  }
  const attempt = await settleDocumentAndConfirmWhenAuthorized(
    input.provider,
    input.kind,
    input.docId,
    input.log,
    input.beforeWrite
  );
  if (!attempt.settled) {
    input.log.warn(
      { docId: input.docId },
      "FS finalizada mas a liquidação falhou"
    );
  }
  return attempt;
}

/** Adoção de documento em recuperação ambígua: a liquidação só é enviada
 * quando a própria tentativa provou que finalizou o rascunho. */
async function settleAdoptedDocumentIfNeeded(
  provider: InvoicingProvider,
  kind: DocumentKind,
  docId: string,
  log: FastifyBaseLogger,
  beforeWrite?: () => Promise<() => void>
): Promise<SettlementAttempt> {
  if (kind !== "FS") {
    return { outcomeUnknown: false, settled: true };
  }
  const attempt = await settleDocumentAndConfirmWhenAuthorized(
    provider,
    kind,
    docId,
    log,
    beforeWrite
  );
  if (!attempt.settled) {
    log.warn({ docId }, "FS adotada finalizada mas a liquidação falhou");
  }
  return attempt;
}

function assertRecoveredDocumentMatchesJob(input: {
  discount?: { valueType: "percentage" | "absolute"; value: number };
  document: ExternalDocument;
  lines?: InvoiceLine[];
  log: FastifyBaseLogger;
  provider: InvoicingProvider;
  requireCompleteMatch?: boolean;
  shopTaxName?: string;
  shopTaxRatePercent?: number;
  trackDocumentDiscount?: boolean;
  zeroRatedTaxName?: string | null;
}): void {
  if (
    !(
      input.trackDocumentDiscount &&
      input.lines?.length &&
      input.document.lines?.length &&
      typeof input.shopTaxRatePercent === "number"
    )
  ) {
    // Sem taxa configurada ou sem linhas na releitura não há prova suficiente
    // para comparar valores; mantém-se a recuperação histórica por chave/ref.
    return;
  }
  const comparison = compareDraftLines({
    discount: input.discount ?? null,
    draftEntity: input.document,
    lines: input.lines,
    providerId: input.provider.provider,
    shopTaxName: input.shopTaxName ?? "",
    shopTaxRatePercent: input.shopTaxRatePercent ?? 0,
    useLineDiscounts:
      input.provider.capabilities.lineDiscounts ??
      input.provider.provider === "moloni",
    zeroRatedTaxName: input.zeroRatedTaxName,
  });
  const useLineDiscounts =
    input.provider.capabilities.lineDiscounts ??
    input.provider.provider === "moloni";
  const sameDiscount = useLineDiscounts
    ? comparison.sameDiscount
    : draftDiscountMatches(
        input.document.globalDiscount ?? null,
        input.discount ?? null
      );
  const matches = input.requireCompleteMatch
    ? comparison.sameLines &&
      comparison.sameTax &&
      comparison.sameTotal &&
      sameDiscount
    : comparison.sameLines && comparison.sameTax;
  if (!matches) {
    input.log.warn(
      {
        docId: input.document.externalId,
        draftLineCount: comparison.draftLineCount,
        jobLineCount: comparison.jobLineCount,
        reason: draftDiscardReason({
          sameDiscount,
          sameLines: comparison.sameLines,
          sameTax: comparison.sameTax,
        }),
      },
      "recovered document lines differ from the current job — refusing adoption"
    );
    throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
  }
}

function assertDraftBeforeFinalize(input: {
  found: ExternalDocument;
  adoptionInput: {
    discount?: { valueType: "percentage" | "absolute"; value: number };
    lines?: InvoiceLine[];
    shopTaxName?: string;
    shopTaxRatePercent?: number;
    trackDocumentDiscount?: boolean;
    zeroRatedTaxName?: string | null;
  };
  log: FastifyBaseLogger;
  provider: InvoicingProvider;
}): void {
  const { found, adoptionInput, log, provider } = input;
  const foundIsFinal = found.state === "final" || found.state === "settled";
  if (
    !(
      (found.state === "draft" || (!foundIsFinal && found.lines?.length)) &&
      adoptionInput.lines?.length
    )
  ) {
    return;
  }
  assertRecoveredDocumentMatchesJob({
    discount: adoptionInput.discount,
    document: found,
    lines: adoptionInput.lines,
    log,
    provider,
    shopTaxName: adoptionInput.shopTaxName,
    shopTaxRatePercent: adoptionInput.shopTaxRatePercent,
    trackDocumentDiscount: adoptionInput.trackDocumentDiscount,
    zeroRatedTaxName: adoptionInput.zeroRatedTaxName,
    requireCompleteMatch: true,
  });
}

async function adoptedSettlementState(input: {
  allowFinalize: boolean;
  beforeWrite?: () => Promise<() => void>;
  docId: string;
  finalizedByThisAttempt: boolean;
  foundState: string | null;
  kind: DocumentKind;
  log: FastifyBaseLogger;
  observedState: string | null;
  provider: InvoicingProvider;
}): Promise<SettlementAttempt> {
  if (input.kind !== "FS" || input.observedState === "settled") {
    return { outcomeUnknown: false, settled: true };
  }
  const provablySafeToSettle =
    input.allowFinalize &&
    input.foundState === "draft" &&
    input.finalizedByThisAttempt;
  if (!provablySafeToSettle) {
    // Uma FS encontrada já final (ou com estado omitido) pode já ter passado
    // pela escrita de liquidação antes do crash/timeout. Sem uma leitura
    // `settled`, não há prova de que nenhuma liquidação esteja em curso.
    return { outcomeUnknown: input.kind === "FS", settled: false };
  }
  return await settleAdoptedDocumentIfNeeded(
    input.provider,
    input.kind,
    input.docId,
    input.log,
    input.beforeWrite
  );
}

async function finalizeAdoptedDocument(input: {
  allowFinalize: boolean;
  beforeWrite?: () => Promise<() => void>;
  docId: string;
  kind: DocumentKind;
  log: FastifyBaseLogger;
  provider: InvoicingProvider;
}): Promise<ExternalDocument | null> {
  if (!input.allowFinalize) {
    return null;
  }
  const releaseWriteGuard = await input.beforeWrite?.();
  try {
    return await callProvider(() =>
      input.provider.finalizeDocument(input.docId, input.kind)
    );
  } catch (err) {
    input.log.info(
      { docId: input.docId, err },
      "recovered invoice finalize attempt failed — likely already finalized"
    );
    return null;
  } finally {
    releaseWriteGuard?.();
  }
}

async function adoptFoundDocument({
  allowFinalize = true,
  beforeWrite,
  createEmailRefused,
  err,
  foundDocument,
  input,
  kind,
  log,
  provider,
  syncedEmailRefused,
}: {
  allowFinalize?: boolean;
  beforeWrite?: () => Promise<() => void>;
  createEmailRefused: boolean;
  err: unknown;
  foundDocument?: ExternalDocument;
  input: {
    idempotencyKey: string;
    reference: string;
    discount?: { valueType: "percentage" | "absolute"; value: number };
    lines?: InvoiceLine[];
    shopTaxName?: string;
    shopTaxRatePercent?: number;
    trackDocumentDiscount?: boolean;
    zeroRatedTaxName?: string | null;
  };
  kind: DocumentKind;
  log: FastifyBaseLogger;
  provider: InvoicingProvider;
  syncedEmailRefused: boolean;
}): Promise<IssuedInvoice> {
  const found =
    foundDocument ??
    (await recoverOrThrow({
      err,
      kind,
      log,
      provider,
      reference: input.reference,
      idempotencyKey: input.idempotencyKey,
    }));
  if (!found) {
    throw err;
  }
  // Um rascunho divergente NUNCA pode ser finalizado para só depois ser
  // recusado — isso deixava um documento fiscal final sem registo local.
  // Quando já há linhas para comparar, a verificação corre antes da escrita;
  // se falhar, o rascunho fica pendente para o pré-voo seguinte o descartar.
  assertDraftBeforeFinalize({
    adoptionInput: input,
    found,
    log,
    provider,
  });
  // O documento adotado pode ser um RASCUNHO (se a falha aconteceu no
  // create): sem o finalizar, a app registava uma «fatura emitida» que
  // não vale fiscalmente e já não podia ser finalizada na app. Um documento
  // já final não precisa de nova escrita de finalização.
  // O rascunho não tem número nem link — quem os tem é o documento
  // finalizado, por isso a resposta do finalize é a fonte certa (com
  // fallback para o que o rascunho tiver).
  const foundAlreadyFinal =
    found.state === "final" || found.state === "settled";
  const finalizedMeta = await finalizeAdoptedDocument({
    allowFinalize: allowFinalize && !foundAlreadyFinal,
    beforeWrite,
    docId: String(found.externalId),
    kind,
    log,
    provider,
  });
  // O documento adotado pode ter sido criado por uma tentativa com um
  // desconto diferente do pedido atual — gravar o desconto do pedido novo
  // deixava a contabilidade local diferente da fatura. Relê o documento
  // e usa o desconto que ele realmente tem; se a leitura falhar, null
  // proíbe gravar o desconto do pedido novo como se fosse do documento.
  // FX1: a taxa de IVA do documento adotado também fica congelada — a
  // releitura usa a mesma fonte do finalize com fallback para o rascunho.
  let recoveredDetails: ExternalDocument | null = null;
  try {
    recoveredDetails = await callProvider(() =>
      provider.getDocument(found.externalId, kind)
    );
  } catch (detailErr) {
    log.info(
      { docId: found.externalId, err: detailErr },
      "recovered invoice detail lookup failed — linking without freezing the tax rate"
    );
  }
  // Um finalize recusado não prova que o documento já esteja finalizado:
  // só se adota como emitido se o estado observado for final. Se continua
  // rascunho (ou o estado é desconhecido), NÃO se grava como fatura —
  // fica recuperável para a próxima tentativa.
  const observedState =
    recoveredDetails?.state ?? finalizedMeta?.state ?? found.state ?? null;
  if (observedState !== "final" && observedState !== "settled") {
    log.warn(
      { docId: found.externalId, state: observedState },
      "recovered document is not in a final state — refusing to adopt as issued"
    );
    throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
  }
  assertRecoveredDocumentMatchesJob({
    discount: input.discount,
    document: recoveredDetails ?? finalizedMeta ?? found,
    lines: input.lines,
    log,
    provider,
    shopTaxName: input.shopTaxName,
    shopTaxRatePercent: input.shopTaxRatePercent,
    trackDocumentDiscount: input.trackDocumentDiscount,
    zeroRatedTaxName: input.zeroRatedTaxName,
  });
  let adoptedDiscount: IssuedInvoice["adoptedDiscount"];
  if (input.trackDocumentDiscount) {
    adoptedDiscount = await readAdoptedDiscount(
      provider,
      kind,
      found.externalId,
      log,
      originalGrossTotalFromLines(input.lines)
    );
    if (adoptedDiscount === null) {
      throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
    }
  }

  const settlement = await adoptedSettlementState({
    allowFinalize,
    beforeWrite,
    docId: String(found.externalId),
    finalizedByThisAttempt: finalizedMeta !== null && !foundAlreadyFinal,
    foundState: found.state ?? null,
    kind,
    log,
    observedState,
    provider,
  });
  return {
    adoptedDiscount,
    docId: String(found.externalId),
    // O tipo certo é o da coleção onde o documento foi encontrado — o NIF
    // atual do cliente pode ter mudado depois da emissão.
    docType: kind === "FR" ? "FR" : "FS",
    emailRefused: syncedEmailRefused || createEmailRefused,
    number:
      finalizedMeta?.number ?? recoveredDetails?.number ?? found.number ?? null,
    permalink:
      finalizedMeta?.permalink ??
      recoveredDetails?.permalink ??
      found.permalink ??
      null,
    // Uma FS adotada segue a mesma regra de uma FS recém-criada: depois
    // de finalizada, liquida-se explicitamente no serviço de faturação.
    settled: settlement.settled,
    settlementOutcomeUnknown: settlement.outcomeUnknown,
    taxRate: recoveredTaxRatePercentFromSources(
      found,
      finalizedMeta,
      recoveredDetails
    ),
  };
}

const IVA_CODE_NAME = /^IVA\d+$/i;

function totalPairTaxRatePercent(doc: ExternalDocument): number | null {
  const beforeTaxes = Number(doc.netTotal?.toString().trim() || Number.NaN);
  const taxes = Number(doc.taxTotal?.toString().trim() || Number.NaN);
  if (
    Number.isFinite(beforeTaxes) &&
    beforeTaxes > 0 &&
    Number.isFinite(taxes) &&
    taxes >= 0
  ) {
    return (taxes / beforeTaxes) * 100;
  }
  return null;
}

/** As respostas chegam por ordem temporal (listagem → finalize → releitura).
 * Totais e linhas nunca se misturam entre respostas: primeiro ganha a mais
 * recente com par completo; sem par completo, ganha a linha utilizável mais
 * recente. */
function recoveredTaxRatePercentFromSources(
  ...documents: Array<ExternalDocument | null>
): number | null {
  const newestFirst = documents
    .filter((doc): doc is ExternalDocument => doc !== null)
    .reverse();
  for (const doc of newestFirst) {
    const totalRate = totalPairTaxRatePercent(doc);
    if (totalRate !== null) {
      return totalRate;
    }
  }
  for (const doc of newestFirst) {
    const lineRate = recoveredTaxRatePercent(doc);
    if (lineRate !== null) {
      return lineRate;
    }
  }
  return null;
}

function recoveredTaxRatePercent(doc: ExternalDocument): number | null {
  const totalRate = totalPairTaxRatePercent(doc);
  if (totalRate !== null) {
    return totalRate;
  }
  const itemValue = itemTaxRatePercent(doc);
  if (itemValue !== null) {
    return itemValue;
  }
  // Só se deriva a taxa do nome quando é um código IVA<n> completo — nomes
  // livres («Isento», «Isento IVA23» ou outro imposto de 0 % da conta)
  // caíam no fallback de 23 % de taxRatePercentFromName e marcavam uma
  // linha da margem a 23 %.
  const taxName = doc.lines?.find((item) => item.taxName)?.taxName;
  return taxName && IVA_CODE_NAME.test(taxName)
    ? taxRatePercentFromName(taxName)
    : null;
}

function itemTaxRatePercent(doc: ExternalDocument): number | null {
  for (const item of doc.lines ?? []) {
    const value = item.taxRateValue;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return null;
}

async function readDocumentTaxesBeforeCreate(
  provider: InvoicingProvider,
  taxExternalId: string,
  taxName: string,
  ratePercent: number,
  hasMarginLines: boolean
): Promise<string | null> {
  try {
    return await assertRegionalTaxExists(
      provider,
      taxExternalId,
      taxName,
      ratePercent,
      hasMarginLines
    );
  } catch (err) {
    // Esta leitura acontece antes de qualquer create: ainda não existe
    // documento fiscal para recuperar, por isso até uma falha de rede aqui é
    // definitiva e liberta o bloqueio de emissão.
    if (
      isAppError(err) &&
      err.code === "INVOICING_PROVIDER_FAILED" &&
      err.details?.ambiguous === true
    ) {
      throw new AppError("INVOICING_PROVIDER_FAILED", {
        ...err.details,
        ambiguous: false,
      });
    }
    throw err;
  }
}

async function recoverOrRejectMissingMoloniTax(opts: {
  input: {
    idempotencyKey: string;
    reference: string;
    trackDocumentDiscount?: boolean;
  };
  log: FastifyBaseLogger;
  missingMoloniTax: boolean;
  provider: InvoicingProvider;
}): Promise<IssuedInvoice | null> {
  if (!opts.missingMoloniTax) {
    return null;
  }
  // Mesmo quando a configuração está incompleta, a recuperação é uma
  // leitura e tem de acontecer antes de falhar: depois de um crash/restart
  // pode já existir documento com esta referência/chave.
  const located = await searchBothDocumentKinds(
    opts.provider,
    opts.input.idempotencyKey,
    opts.input.reference
  );
  if (located.found?.externalId) {
    return await adoptFoundDocument({
      createEmailRefused: false,
      err: new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true }),
      foundDocument: located.found,
      input: opts.input,
      kind: located.kind,
      log: opts.log,
      provider: opts.provider,
      syncedEmailRefused: false,
      allowFinalize: false,
    });
  }
  throw new AppError("INVOICING_TAX_NOT_SELECTED");
}

function documentLinesForProvider(input: {
  lines: InvoiceLine[];
  providerId: string;
  ratePercent: number;
  taxExternalId: string;
  zeroRatedTaxName: string | null;
}): CreateInvoiceLineInput[] {
  return input.lines.map((line) => {
    const lineRate = line.marginScheme ? 0 : input.ratePercent;
    const itemCode = line.itemCode?.trim() || "ART-GENERICO";
    const description = line.marginScheme
      ? `${line.name} — ${MARGIN_EXEMPTION_MENTION}`.slice(0, 200)
      : line.name.slice(0, 200);
    const base = {
      description,
      itemCode,
      lineType: line.lineType ?? "product",
      quantity: line.quantity,
      unitPriceNet: netUnitPriceEuros(line.unitPriceGrossCents, lineRate),
    };
    return line.marginScheme
      ? {
          ...base,
          taxExemptionCode: MARGIN_EXEMPTION_CODE,
          ...(input.providerId === "moloni"
            ? {}
            : { taxExternalId: input.zeroRatedTaxName ?? ZERO_RATED_TAX_NAME }),
        }
      : { ...base, taxExternalId: input.taxExternalId };
  });
}

async function syncIssueDocumentCustomer(
  prisma: PrismaClient,
  provider: InvoicingProvider,
  input: {
    customer?: InvoiceCustomer | null;
    draftPending?: boolean;
    preferRecovery?: boolean;
  },
  log: FastifyBaseLogger
): Promise<{ code: string; emailRefused: boolean }> {
  if (!input.customer) {
    return { code: "", emailRefused: false };
  }
  return await syncInvoicingCustomer(prisma, provider, input.customer).catch(
    (err) =>
      customerSyncFailure(
        err,
        log,
        Boolean(input.preferRecovery) || Boolean(input.draftPending)
      )
  );
}

function hasPossiblePriorDocument(input: {
  draftPending?: boolean;
  possiblePriorDocument?: boolean;
  preferRecovery?: boolean;
}): boolean {
  return Boolean(
    input.preferRecovery || input.draftPending || input.possiblePriorDocument
  );
}

function documentKindForIssue(
  hasTaxId: boolean,
  matchedDraftKind?: DocumentKind
): DocumentKind {
  return matchedDraftKind ?? (hasTaxId ? "FR" : "FS");
}

async function issueDocument(
  prisma: PrismaClient,
  log: FastifyBaseLogger,
  input: {
    customer: InvoiceCustomer | null;
    lines: InvoiceLine[];
    idempotencyKey: string;
    payments: InvoicePaymentInput[];
    reference: string;
    /** Desconto global sobre o total. */
    discount?: { valueType: "percentage" | "absolute"; value: number };
    /** Observações impressas no documento — alguns fornecedores não têm
     * campo próprio de método de pagamento na fatura, por isso vai aqui. */
    observations?: string;
    /** Retry de uma emissão ambígua: procura/adota pela referência antes
     * de qualquer create — a recuperação é uma leitura. */
    preferRecovery?: boolean;
    /** O pré-voo encontrou um rascunho pendente desta emissão: já existe
     * documento fiscal por resolver, por isso uma falha na sincronização
     * do cliente é outcome desconhecido e não falha definitiva. */
    draftPending?: boolean;
    /** Rascunho já comparado linha a linha no pré-voo: finaliza-se e
     * adota-se diretamente, sem novo create no serviço de faturação. */
    matchedDraft?: ExternalDocument;
    /** Coleção FR/FS onde o pré-voo encontrou o rascunho — não se deriva
     * do NIF atual nem do corpo normalizado da Cloud. */
    matchedDraftKind?: DocumentKind;
    /** O pré-voo saiu por falta de imposto sem reconciliar rascunhos: neste
     * pedido nenhum rascunho pode ser finalizado, mesmo que uma releitura
     * posterior já mostre o imposto escolhido. */
    disallowDraftFinalization?: boolean;
    /** Reparações persistem o desconto do documento — a adoção relê-o e
     * uma leitura impossível falha como ambíguo. Vendas não o usam. */
    trackDocumentDiscount?: boolean;
    /** Marca persistente/retry de uma tentativa anterior que pode ter chegado
     * ao provider; falhas de leitura pré-create continuam ambíguas. */
    possiblePriorDocument?: boolean;
    /** Snapshot único lido no pré-voo; sem ele a emissão não pode reler uma
     * seleção de imposto diferente a meio da mesma operação. */
    config?: InvoicingConfigSnapshot;
  }
): Promise<IssuedInvoice> {
  // O snapshot do pré-voo fixa o imposto, mas não pode congelar a permissão
  // local de faturar: se ela foi desligada depois do pré-voo, nenhuma escrita
  // fiscal nova pode arrancar. A leitura é só de enablement/timezone — a
  // seleção de imposto continua a vir do snapshot único.
  const settings = await getOrCreateShopSettings(prisma);
  assertInvoicingEnabled(settings);
  assertCloudPairingCurrent(settings, input.config);
  const preserveConnectionAmbiguity = hasPossiblePriorDocument(input);
  const config =
    input.config ??
    (await loadInvoicingConfig(prisma, {
      preservePreCreateAmbiguity: preserveConnectionAmbiguity,
    }));
  const { provider, ratePercent, taxExternalId, taxName } = config;
  // O snapshot fixa o imposto, não a autorização: uma revogação/alteração
  // da ligação depois do pré-voo bloqueia qualquer escrita fiscal nova.
  await assertSnapshotConnectionCurrent(
    provider,
    input.config,
    preserveConnectionAmbiguity
  );
  const acquireWriteAuthorization = (ambiguousOnFailure: boolean) =>
    acquireInvoicingWriteAuthorization(prisma, provider, config, {
      ambiguousOnFailure,
      preserveAmbiguity: preserveConnectionAmbiguity,
    });
  const recoveredBeforeTaxSelection = await recoverOrRejectMissingMoloniTax({
    input,
    log,
    missingMoloniTax: missingMoloniTaxSelection({ provider, taxExternalId }),
    provider,
  });
  if (recoveredBeforeTaxSelection) {
    return recoveredBeforeTaxSelection;
  }
  const hasTaxId = Boolean(input.customer?.taxId?.trim());
  const kind = documentKindForIssue(hasTaxId, input.matchedDraftKind);
  const date = toIsoDateString(new Date(), resolveShopTimezone(settings));

  const hasMarginLines = input.lines.some((line) => line.marginScheme);
  // O cap do desconto absoluto é calculado UMA vez no caminho de emissão
  // (venda/reparação) com o mesmo snapshot de configuração usado no saldo,
  // na comparação de rascunhos e na persistência. Recalcular aqui com uma
  // segunda leitura da região podia divergir o valor do documento do valor
  // validado/persistido se a região mudasse a meio da emissão.
  const discount = input.discount;
  const zeroRatedTaxName = await readDocumentTaxesBeforeCreate(
    provider,
    taxExternalId,
    taxName,
    ratePercent,
    hasMarginLines
  );
  const adoptionInput = {
    ...input,
    shopTaxName: taxName,
    shopTaxRatePercent: ratePercent,
    zeroRatedTaxName,
  };

  const synced = await syncIssueDocumentCustomer(prisma, provider, input, log);
  const clientCode = synced.code;

  const documentLines = documentLinesForProvider({
    lines: input.lines,
    providerId: provider.provider,
    ratePercent,
    taxExternalId,
    zeroRatedTaxName,
  });

  const createInput = (includeEmail: boolean): CreateInvoiceInput => ({
    customer: input.customer
      ? {
          code: clientCode,
          email:
            includeEmail && input.customer?.email
              ? input.customer.email
              : undefined,
          name: input.customer.name,
          taxId: input.customer.taxId?.trim() || undefined,
        }
      : null,
    date,
    discount,
    documentTaxExemptionCode: hasMarginLines
      ? MARGIN_EXEMPTION_CODE
      : undefined,
    dueDate: date,
    idempotencyKey: input.idempotencyKey,
    kind,
    lines: documentLines,
    observations:
      [
        hasMarginLines ? MARGIN_EXEMPTION_MENTION : null,
        input.observations || null,
      ]
        .filter(Boolean)
        .join("\n") || undefined,
    payments: input.payments,
    reference: input.reference,
  });
  const createCall = async (includeEmail = true) =>
    await withInvoicingWriteGuard(
      () => acquireWriteAuthorization(preserveConnectionAmbiguity),
      () =>
        callProvider(() => provider.createDocument(createInput(includeEmail)))
    );

  if (input.matchedDraft?.externalId) {
    return await adoptFoundDocument({
      createEmailRefused: false,
      err: new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true }),
      foundDocument: input.matchedDraft,
      input: adoptionInput,
      kind,
      log,
      provider,
      syncedEmailRefused: synced.emailRefused,
      allowFinalize: !input.disallowDraftFinalization,
      beforeWrite: () => acquireWriteAuthorization(true),
    });
  }

  if (input.preferRecovery) {
    // O retry de «Pendente» nunca começa por criar: primeiro lê pela
    // referência/chave. Se a leitura falhar, pára como ambíguo; se não
    // existir documento, a Cloud já libertou a referência e o create pode
    // seguir com a mesma chave idempotente.
    // Procura nos dois tipos: o cliente pode ter ganho NIF depois da
    // primeira tentativa, mudando o tipo calculado no retry (FS → FR).
    const located = await searchBothDocumentKinds(
      provider,
      input.idempotencyKey,
      input.reference
    );
    if (located.found?.externalId) {
      return await adoptFoundDocument({
        createEmailRefused: false,
        err: new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true }),
        foundDocument: located.found,
        input: adoptionInput,
        kind: located.kind,
        log,
        provider,
        syncedEmailRefused: synced.emailRefused,
        allowFinalize: !input.disallowDraftFinalization,
        beforeWrite: () => acquireWriteAuthorization(true),
      });
    }
  }

  // Recuperação de emissão ambígua: timeout/5xx ou conflito de chave
  // significam que o documento PODE já existir no provider. Antes de
  // desistir (ou de um retry futuro), procura-o e adota-o — nunca se emite
  // um segundo documento fiscal às cegas.
  let created: ExternalDocument;
  let createEmailRefused = false;
  try {
    const outcome = await createWithEmailRetry({
      createCall,
      hasEmail: Boolean(input.customer?.email),
      log,
      reference: input.reference,
    });
    created = outcome.created;
    createEmailRefused = outcome.emailRefused;
  } catch (err) {
    return adoptFoundDocument({
      createEmailRefused,
      err,
      input: adoptionInput,
      kind,
      log,
      provider,
      syncedEmailRefused: synced.emailRefused,
      allowFinalize: !input.disallowDraftFinalization,
      beforeWrite: () => acquireWriteAuthorization(true),
    });
  }

  const docId = created.externalId;
  if (!docId) {
    // 2xx sem id legível — o documento pode existir server-side.
    log.warn({ created }, "provider create returned no document id");
    throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
  }

  // A partir daqui o documento JÁ existe: qualquer falha no finalize é
  // ambígua para efeitos de retry, mesmo uma rejeição definitiva.
  // Replay idempotente (documento original já finalizado): não se manda
  // finalize a um documento final — o provider recusa e a emissão caía em
  // ambíguo sem gravar o documento existente. Se o create omitir o estado,
  // uma leitura positiva antes da finalização decide qual dos casos é este.
  const observedCreated = await readCreatedDocumentState(
    provider,
    kind,
    String(docId),
    created,
    log
  );
  const alreadyFinal =
    provider.capabilities.finalOnCreate === true ||
    observedCreated.state === "final" ||
    observedCreated.state === "finalized" ||
    observedCreated.state === "settled";
  if (input.disallowDraftFinalization && !alreadyFinal) {
    // O pré-voo não conseguiu reconciliar rascunhos por falta de imposto.
    // Mesmo que o create/replay devolva um rascunho existente, este pedido
    // não o pode finalizar sem comparação de linhas/total/desconto.
    log.warn(
      { docId, reference: input.reference },
      "document create replayed an unreconciled draft — leaving it pending"
    );
    throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
  }
  let finalized = observedCreated;
  if (!alreadyFinal) {
    finalized = await withInvoicingWriteGuard(
      () => acquireWriteAuthorization(true),
      () =>
        callProvider(() => provider.finalizeDocument(docId, kind)).catch(() => {
          throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
        })
    );
  }

  // FS (sem NIF) pode nascer «por pagar» mesmo depois de paga — liquida-a
  // explicitamente (a FR, fatura-recibo, já nasce liquidada pela natureza
  // do documento). Best-effort: a FS finalizada é válida; se a liquidação
  // falhar, o operador é avisado e pode liquidá-la manualmente no provider.
  const settlement = await settlementForCreatedDocument({
    alreadyFinal,
    beforeWrite: () => acquireWriteAuthorization(true),
    created: observedCreated,
    docId: String(docId),
    finalized,
    kind,
    log,
    provider,
  });
  const settled = settlement.settled;
  const settlementOutcomeUnknown = settlement.outcomeUnknown;

  return {
    docId: String(docId),
    docType: hasTaxId ? "FR" : "FS",
    emailRefused: synced.emailRefused || createEmailRefused,
    number: finalized.number ?? null,
    permalink: finalized.permalink ?? created.permalink ?? null,
    settled,
    settlementOutcomeUnknown,
    taxRate: itemTaxRatePercent(finalized) ?? itemTaxRatePercent(created),
  };
}

// In-flight issuance claims. A provider call is an irreversible
// numbered fiscal document — two concurrent issues for the same
// sale/job (double-click, two tabs) would emit two legal documents.
// The check-then-write below is not atomic, so this process-level
// claim serializes it (single-instance deployment, like the outbox
// worker's isProcessing flag).
// Timeout/rede é ambíguo: o documento fiscal pode existir no provider sem o
// sabermos. Nesses casos o claim fica retido este tempo e o operador deve
// verificar o fornecedor antes de retry — nunca emitir um 2º doc.
const AMBIGUOUS_CLAIM_HOLD_MS = 10 * 60_000;

const activeIssuanceKeys = new Set<string>();
const issuanceHoldTimers = new Map<string, NodeJS.Timeout>();

function cancelIssuanceHoldTimer(claimKey: string): void {
  const timer = issuanceHoldTimers.get(claimKey);
  if (timer) {
    clearTimeout(timer);
    issuanceHoldTimers.delete(claimKey);
  }
}

function beginIssuanceClaim(claimKey: string): boolean {
  const recoveryRetry = ambiguousIssuingKeys.has(claimKey);
  if (
    activeIssuanceKeys.has(claimKey) ||
    (issuingKeys.has(claimKey) && !recoveryRetry)
  ) {
    throw new AppError("ALREADY_INVOICED");
  }
  if (recoveryRetry) {
    // O retry é dono do claim enquanto recupera; o temporizador do hold
    // anterior não pode libertar esta tentativa a meio.
    cancelIssuanceHoldTimer(claimKey);
  }
  activeIssuanceKeys.add(claimKey);
  issuingKeys.add(claimKey);
  return recoveryRetry;
}

function holdAmbiguousIssuanceClaim(claimKey: string): void {
  ambiguousIssuingKeys.add(claimKey);
  cancelIssuanceHoldTimer(claimKey);
  const timer = setTimeout(() => {
    // O bloqueio de mutações expira, mas o marcador de recuperação fica:
    // enquanto o processo se lembrar da ambiguidade, qualquer nova emissão
    // tem de procurar/adotar pela referência antes de criar.
    issuanceHoldTimers.delete(claimKey);
    issuingKeys.delete(claimKey);
  }, AMBIGUOUS_CLAIM_HOLD_MS);
  timer.unref();
  issuanceHoldTimers.set(claimKey, timer);
}

function endActiveIssuanceClaim(claimKey: string): void {
  activeIssuanceKeys.delete(claimKey);
}

function releaseIssuanceClaim(claimKey: string): void {
  cancelIssuanceHoldTimer(claimKey);
  activeIssuanceKeys.delete(claimKey);
  ambiguousIssuingKeys.delete(claimKey);
  issuingKeys.delete(claimKey);
}

function finishIssuanceClaim(
  claimKey: string,
  outcome: {
    ambiguousFailure: boolean;
    definiteFailure: boolean;
    recoveryRetry: boolean;
  }
): void {
  endActiveIssuanceClaim(claimKey);
  if (outcome.ambiguousFailure) {
    return;
  }
  if (outcome.definiteFailure && outcome.recoveryRetry) {
    // Uma falha definitiva durante o retry não prova que o documento ambíguo
    // original não exista. Mantém a recuperação pendente.
    holdAmbiguousIssuanceClaim(claimKey);
    return;
  }
  releaseIssuanceClaim(claimKey);
}

function isAmbiguousProviderFailure(err: unknown): boolean {
  return isAppError(err) && err.details?.ambiguous === true;
}

/**
 * Persists the issued document's link on the local record. The provider
 * call already created an irreversible numbered fiscal document, so a
 * failed full update must never leave `invoiceDocId` empty — a retry
 * would then issue a SECOND legal document. Fallback: record the docId
 * alone; if even that fails, log.fatal for manual reconciliation.
 */
async function persistIssuedInvoice(opts: {
  docId: string;
  log: FastifyBaseLogger;
  ref: string;
  writeDocIdOnly: () => Promise<unknown>;
  writeFull: () => Promise<unknown>;
}) {
  try {
    await opts.writeFull();
  } catch (err) {
    try {
      await opts.writeDocIdOnly();
      opts.log.error(
        { docId: opts.docId, err, ref: opts.ref },
        "invoice metadata write failed — docId recorded, reconcile fields"
      );
    } catch (persistErr) {
      opts.log.fatal(
        { docId: opts.docId, err: persistErr, ref: opts.ref },
        "FISCAL_DOC_ORPHANED — provider document exists but is unrecorded; reconcile manually and DO NOT re-issue"
      );
    }
    throw err;
  }
}

/**
 * Após falha ambígua ou conflito de criação: procura o documento já criado
 * no provider e, se existir, adota-o — gravando as refs na reparação/venda
 * em vez de emitir um segundo documento fiscal.
 */
async function recoverOrThrow(opts: {
  err: unknown;
  idempotencyKey: string;
  kind: DocumentKind;
  log: FastifyBaseLogger;
  provider: InvoicingProvider;
  reference: string;
}): Promise<ExternalDocument | null> {
  const ambiguous = isAmbiguousProviderFailure(opts.err);
  // Um conflito de chave/referência significa «o documento pode já existir»,
  // por isso a recuperação procura antes de qualquer retry. Uma validação
  // normal NÃO tem documento para adotar: recuperar seria associar uma
  // fatura estranha ou esconder o erro verdadeiro.
  const conflict =
    providerErrorCause(opts.err)?.conflict === true ||
    (isAppError(opts.err) && opts.err.details?.conflict === true);
  if (!(ambiguous || conflict)) {
    return null;
  }
  const found = await findIssuedDocument(
    opts.provider,
    opts.kind,
    opts.idempotencyKey,
    opts.reference
  );
  if (!found?.externalId) {
    return null;
  }
  opts.log.info(
    { docId: found.externalId, uid: opts.idempotencyKey },
    "invoice recovered from provider after ambiguous failure — adopting instead of re-issuing"
  );
  return found;
}

/**
 * Resolução ativa da janela de ambiguidade (decisão do mentor): uma marca
 * `invoiceIssuingAt` sem `invoiceDocId` é uma emissão encalhada por crash
 * e NÃO expira por tempo. Na próxima tentativa de mutação financeira ou
 * faturação, confirma-se no provider pela chave de emissão e referência:
 * - documento existe → adota-o (a reparação fica faturada);
 * - não existe → a emissão morreu antes do create: limpa a marca;
 * - provider incontactável → "unknown" e o bloqueio mantém-se.
 */
/** Procura o documento nos dois tipos em modo estrito — devolve o tipo em
 * que foi achado para as chamadas seguintes usarem o tipo certo. */
async function searchBothDocumentKinds(
  provider: InvoicingProvider,
  idempotencyKey: string,
  reference: string
): Promise<{ found: ExternalDocument | null; kind: DocumentKind }> {
  const kinds: DocumentKind[] = ["FR", "FS"];
  for (const kind of kinds) {
    const found = await findIssuedDocument(
      provider,
      kind,
      idempotencyKey,
      reference,
      true
    );
    if (found?.externalId) {
      return { found, kind };
    }
  }
  return { found: null, kind: kinds[0] };
}

interface InvoiceRepairRow {
  itemCode: string | null;
  price: unknown;
  repairName: string;
}

interface InvoicePartRow {
  itemCode: string | null;
  partName: string;
  quantity: number;
  taxExemptionReason: string | null;
  totalCost: unknown;
  tradeInId: string | null;
  unitPrice: unknown;
}

function invoiceLinesFromJobRows(
  repairs: InvoiceRepairRow[],
  parts: InvoicePartRow[]
): InvoiceLine[] {
  return [
    ...repairs.map((repair) => ({
      itemCode: repair.itemCode ?? "SRV-REPARACAO",
      lineType: "service" as const,
      name: repair.repairName,
      quantity: 1,
      unitPriceGrossCents: Math.round(Number(repair.price) * 100),
    })),
    ...parts.map((part) => ({
      itemCode: part.itemCode,
      lineType: "product" as const,
      marginScheme:
        part.taxExemptionReason === "M13" || Boolean(part.tradeInId),
      name: part.partName,
      quantity: part.quantity,
      unitPriceGrossCents: Math.round(Number(part.unitPrice) * 100),
    })),
  ];
}

export type IssuanceLockResettle = "mutable" | "invoiced" | "unknown";

export async function resettleJobIssuanceLock(
  prisma: DbClient,
  job: {
    id: string;
    invoiceDocId?: string | null;
    invoiceIssuingAt?: Date | null;
  }
): Promise<IssuanceLockResettle> {
  if (job.invoiceDocId) {
    return "invoiced";
  }
  // Emissão viva ou em hold ambíguo NESTE processo — primeiro que tudo:
  // a falha ambígua limpa a marca na BD mas o hold de 10 min continua a
  // proibir mutações (o documento pode já existir no provider).
  if (issuingKeys.has(`job:${job.id}`)) {
    return "unknown";
  }
  if (!job.invoiceIssuingAt) {
    return "mutable";
  }
  const log = getAppInstance()?.log;
  const full = await prisma.job.findUnique({
    include: { customer: { select: customerOperationalSelect } },
    where: { id: job.id },
  });
  if (!full) {
    return "mutable";
  }
  if (full.invoiceDocId) {
    return "invoiced";
  }
  if (!full.invoiceIssuingAt) {
    return "mutable";
  }
  // A claim que estamos a resolver é a que o chamador leu — se a marca
  // mudou entretanto, pertence a uma emissão NOVA e limpar/consultar em
  // nome da antiga podia limpar o bloqueio dela.
  if (
    job.invoiceIssuingAt &&
    full.invoiceIssuingAt.getTime() !== job.invoiceIssuingAt.getTime()
  ) {
    return "unknown";
  }
  let provider: InvoicingProvider;
  let ratePercent: number;
  let taxName: string;
  try {
    ({ provider, ratePercent, taxName } = await loadInvoicingConfig(
      prisma as PrismaClient
    ));
  } catch {
    // Sem configuração não há como confirmar — manter o bloqueio.
    return "unknown";
  }
  // Procurar nos DOIS tipos — o NIF pode ter sido acrescentado depois de
  // uma emissão interrompida de FS, e procurar só FR escondia-a.
  let located: { found: ExternalDocument | null; kind: DocumentKind } | null =
    null;
  try {
    located = await searchBothDocumentKinds(
      provider,
      `job:${job.id}`,
      full.jobCode
    );
  } catch (err) {
    log?.warn(
      { err, jobId: job.id },
      "issuance lock resettle — provider unreachable, keeping lock"
    );
    return "unknown";
  }
  const { found, kind } = located;
  // Rascunho (crash entre o create e o finalize): quem não tem permissão
  // de faturação NUNCA o finaliza nem apaga — o bloqueio mantém-se até um
  // utilizador autorizado o resolver no ecrã Faturar.
  if (found?.externalId && found.state === "draft") {
    throw new AppError("INVOICE_DRAFT_PENDING");
  }
  if (!found?.externalId) {
    // A emissão morreu antes de criar o documento — limpar o encalhe.
    // Condicional à marca lida: se entretanto começou uma NOVA emissão,
    // apagar a marca dela desbloqueava linhas a meio da emissão.
    const cleared = await prisma.job.updateMany({
      data: { invoiceIssuingAt: null },
      where: {
        id: job.id,
        invoiceIssuingAt: job.invoiceIssuingAt ?? full.invoiceIssuingAt,
      },
    });
    if (cleared.count === 0) {
      return "unknown";
    }
    return "mutable";
  }
  const [recoveryRepairs, recoveryParts] = await Promise.all([
    prisma.jobRepair.findMany({
      select: { itemCode: true, price: true, repairName: true },
      where: { jobId: job.id },
    }),
    prisma.jobPart.findMany({
      select: {
        itemCode: true,
        partName: true,
        quantity: true,
        taxExemptionReason: true,
        totalCost: true,
        tradeInId: true,
        unitPrice: true,
      },
      where: { jobId: job.id },
    }),
  ]);
  const recoveryLines = invoiceLinesFromJobRows(recoveryRepairs, recoveryParts);
  const zeroRatedTaxName = await zeroRatedTaxNameForDraft(
    provider,
    recoveryLines
  );
  // O documento existe — adotá-lo com o mesmo mecanismo da recuperação.
  // O erro sintético de conflito só serve para o recoverOrThrow interno
  // prosseguir; o documento já foi confirmado acima.
  const adopted = await adoptFoundDocument({
    createEmailRefused: false,
    err: new AppError("INVOICING_PROVIDER_FAILED", {
      ambiguous: true,
    }),
    input: {
      idempotencyKey: `job:${job.id}`,
      reference: full.jobCode,
      lines: recoveryLines,
      shopTaxName: taxName,
      shopTaxRatePercent: ratePercent,
      trackDocumentDiscount: true,
      zeroRatedTaxName,
    },
    kind,
    log: log ?? (console as unknown as FastifyBaseLogger),
    provider,
    syncedEmailRefused: false,
    allowFinalize: false,
  });
  const [repairs, parts] = await Promise.all([
    prisma.jobRepair.findMany({ where: { jobId: job.id } }),
    prisma.jobPart.findMany({ where: { jobId: job.id } }),
  ]);
  const linesTotalCents =
    repairs.reduce(
      (sum: number, r: { price: unknown }) =>
        sum + Math.round(Number(r.price) * 100),
      0
    ) +
    parts.reduce(
      (sum: number, pt: { totalCost: unknown }) =>
        sum + Math.round(Number(pt.totalCost) * 100),
      0
    );
  const effectiveDiscount = adopted.adoptedDiscount ?? undefined;
  const discountCents =
    linesTotalCents - discountedTotalCents(linesTotalCents, effectiveDiscount);
  await persistIssuedInvoice({
    docId: adopted.docId,
    log: log ?? (console as unknown as FastifyBaseLogger),
    ref: full.jobCode,
    writeDocIdOnly: () =>
      prisma.job.update({
        data: {
          invoiceDiscountCents: discountCents,
          invoiceDocId: adopted.docId,
          invoiceDocType: adopted.docType,
          invoiceSettlementOutcomeUnknown: adopted.settlementOutcomeUnknown,
          invoiceSettlementPending: adopted.settled === false,
        },
        where: { id: job.id },
      }),
    writeFull: () =>
      prisma.job.update({
        data: {
          invoiceDiscountCents: discountCents,
          invoiceDocId: adopted.docId,
          invoiceDocType: adopted.docType,
          invoiceNumber: adopted.number,
          invoicePermalink: adopted.permalink,
          invoiceSettlementOutcomeUnknown: adopted.settlementOutcomeUnknown,
          invoiceSettlementPending: adopted.settled === false,
          invoicedAt: new Date(),
        },
        where: { id: job.id },
      }),
  });
  return "invoiced";
}

async function writeInvoiceSettlementPending(
  prisma: PrismaClient,
  docId: string,
  kind: DocumentKind,
  pending: boolean,
  outcomeUnknown: boolean,
  onlyIfStillPending = false
): Promise<number> {
  const data = {
    invoiceSettlementOutcomeUnknown: pending ? outcomeUnknown : false,
    invoiceSettlementPending: pending,
  };
  const where = {
    invoiceDocId: docId,
    invoiceDocType: kind,
    ...(onlyIfStillPending ? { invoiceSettlementPending: true } : {}),
  };
  // Job e sale ficam na mesma transação: uma gravação parcial nunca deixa a
  // marca de incógnita visível só numa das entidades. Se a transação falhar
  // com commit incerto, o provider ainda não foi chamado; a marca eventualmente
  // gravada fica conservadoramente em read-only até uma liquidação manual no
  // serviço de faturação ser confirmada pela releitura.
  const [jobResult, saleResult] = await prisma.$transaction([
    prisma.job.updateMany({
      data,
      where,
    }),
    prisma.sale.updateMany({
      data,
      where,
    }),
  ]);
  return jobResult.count + saleResult.count;
}

const settlementRecheckLocks = new Map<string, Promise<void>>();

async function withSettlementRecheckLock<T>(
  docId: string,
  kind: DocumentKind,
  operation: () => Promise<T>
): Promise<T> {
  const key = `${kind}:${docId}`;
  const previous = settlementRecheckLocks.get(key) ?? Promise.resolve();
  const scheduled = previous.catch(() => undefined).then(operation);
  // Entrada settled por documento, como no lock de emissões da Cloud: evita a
  // corrida de remoção quando já existe um sucessor encadeado.
  settlementRecheckLocks.set(
    key,
    scheduled.then(
      () => undefined,
      () => undefined
    )
  );
  return await scheduled;
}

/** Re-verificação operacional de uma liquidação incógnita: primeiro lê o
 * documento (uma liquidação manual no backoffice limpa a pendência sem novo
 * write); só se continuar finalizada por liquidar tenta a liquidação real.
 * O resultado é gravado localmente para a pendência sobreviver a refresh,
 * reinício e falha intermitente do provider. */
async function recheckDocumentSettlementLocked(
  prisma: PrismaClient,
  docId: string,
  kind: DocumentKind
): Promise<{ settled: boolean }> {
  const config = await loadInvoicingConfig(prisma);
  const { provider } = config;
  const localWhere = { invoiceDocId: docId, invoiceDocType: kind };
  const [job, sale] = await Promise.all([
    prisma.job.findFirst({
      select: { invoiceSettlementOutcomeUnknown: true },
      where: localWhere,
    }),
    prisma.sale.findFirst({
      select: { invoiceSettlementOutcomeUnknown: true },
      where: localWhere,
    }),
  ]);
  const current = await callProvider(() => provider.getDocument(docId, kind));
  if (kind === "FR" || current.state === "settled") {
    await writeInvoiceSettlementPending(
      prisma,
      docId,
      kind,
      false,
      false,
      true
    );
    return { settled: true };
  }
  if (
    job?.invoiceSettlementOutcomeUnknown ||
    sale?.invoiceSettlementOutcomeUnknown
  ) {
    // «Por pagar» depois de um timeout não prova que a primeira liquidação já
    // não está em curso no fornecedor. Sem chave de idempotência própria, a
    // recuperação só reconcilia leituras; nunca escreve uma segunda liquidação.
    await writeInvoiceSettlementPending(prisma, docId, kind, true, true, true);
    return { settled: false };
  }
  if (!(current.state === "final" || current.state === "finalized")) {
    // Uma resposta sem estado não prova que o documento está finalizado e
    // liquidável. Também um rascunho nunca pode ser liquidado pela recuperação.
    await writeInvoiceSettlementPending(prisma, docId, kind, true, false, true);
    return { settled: false };
  }
  // A autorização é adquirida antes de gravar a intenção e fica retida até
  // à liquidação terminar: se a configuração for recusada, nenhuma intenção
  // falsa fica gravada; se a gravação falhar, o serviço nunca é chamado.
  const releaseWriteGuard = await acquireInvoicingWriteAuthorization(
    prisma,
    provider,
    config
  );
  try {
    // Antes de atravessar a fronteira de escrita, a própria intenção fica
    // durável como incógnita. Se o processo cair aqui, a próxima recuperação
    // entra no ramo read-only em vez de repetir uma liquidação possivelmente
    // já enviada. Se esta gravação falhar, o provider nem sequer é chamado.
    const claimedRows = await writeInvoiceSettlementPending(
      prisma,
      docId,
      kind,
      true,
      true,
      true
    );
    if (claimedRows === 0) {
      // A pendência pode ter sido limpa por outra verificação antes desta
      // gravação. Relê o vínculo exato: só uma pendência já limpa confirma;
      // um vínculo ausente nunca é tratado como liquidação confirmada.
      const [jobAfter, saleAfter] = await Promise.all([
        prisma.job.findFirst({
          select: { invoiceSettlementPending: true },
          where: localWhere,
        }),
        prisma.sale.findFirst({
          select: { invoiceSettlementPending: true },
          where: localWhere,
        }),
      ]);
      const linked = jobAfter ?? saleAfter;
      return { settled: linked?.invoiceSettlementPending === false };
    }
    const attempt = await settleDocumentAndConfirm(provider, kind, docId);
    await writeInvoiceSettlementPending(
      prisma,
      docId,
      kind,
      !attempt.settled,
      attempt.outcomeUnknown,
      true
    );
    if (!attempt.settled && attempt.outcomeUnknown) {
      throw new AppError("INVOICING_OUTCOME_UNKNOWN", { phase: "settle" });
    }
    return { settled: attempt.settled };
  } finally {
    releaseWriteGuard();
  }
}

export async function recheckDocumentSettlement(
  prisma: PrismaClient,
  docId: string,
  kind: DocumentKind
): Promise<{ settled: boolean }> {
  // Duas verificações autorizadas do mesmo documento nunca se sobrepõem: a
  // segunda lê o estado já depois da primeira terminar, em vez de repetir uma
  // liquidação que podia estar em curso.
  return await withSettlementRecheckLock(docId, kind, () =>
    recheckDocumentSettlementLocked(prisma, docId, kind)
  );
}

/** Confirma um vínculo antigo sem tipo antes de o reparar: o ID sequencial
 * só passa a valer para PDF/email/liquidação se o documento lido no tipo
 * pedido trouxer a referência local esperada. Sem essa prova, um tipo errado
 * nunca é gravado nem autorizado. */
export async function verifyDocumentTypeForReconciliation(
  prisma: PrismaClient,
  input: { docId: string; docType: DocumentKind; reference: string }
): Promise<void> {
  const { provider } = await loadInvoicingConfig(prisma);
  const document = await callProvider(() =>
    provider.getDocument(input.docId, input.docType)
  );
  if (document.reference !== input.reference) {
    throw new AppError("NOT_FOUND");
  }
}

/** Envia o documento por email através do serviço de faturação quando essa
 * capacidade existe; sem ela (Moloni), usa o email já configurado da loja
 * com o PDF em anexo. Nunca chama o endpoint de email da Cloud nesse caso. */
export async function sendDocumentEmail(
  prisma: PrismaClient,
  input: {
    docType: "FS" | "FR" | "NC";
    docId: string;
    email: string;
    name: string;
  }
): Promise<void> {
  const { provider } = await loadInvoicingConfig(prisma);
  const providerSendEmail = provider.sendDocumentByEmail;
  if (provider.capabilities.sendEmail && providerSendEmail) {
    await callProvider(() =>
      providerSendEmail.call(provider, input.docId, input.docType, {
        body: "Segue em anexo o documento da sua compra. Obrigado pela preferência.",
        email: input.email,
        subject: "O seu documento",
      })
    );
    return;
  }
  if (!isEmailConfigured()) {
    throw new AppError("EMAIL_NOT_CONFIGURED");
  }
  const pdf = await fetchDocumentPdf(prisma, input.docId, input.docType);
  await sendEmail({
    attachments: [{ content: pdf, filename: "documento.pdf" }],
    subject: "O seu documento",
    text: "Segue em anexo o documento da sua compra. Obrigado pela preferência.",
    to: input.email,
  });
}

/** true quando o documento pode ser enviado por email — nativamente pelo
 * serviço de faturação ou pelo SMTP já configurado da loja. */
export async function invoicingEmailAvailable(
  prisma: PrismaClient
): Promise<boolean> {
  try {
    const { provider } = await loadInvoicingConfig(prisma);
    return Boolean(
      (provider.capabilities.sendEmail && provider.sendDocumentByEmail) ||
        isEmailConfigured()
    );
  } catch {
    return false;
  }
}

/** Pede o PDF ao fornecedor na hora. Links temporários de PDF são sensíveis:
 * nunca são gravados, registados em logs nem devolvidos ao cliente. */
/** Lê o documento original no serviço de faturação — usado pelo diálogo de
 * nota de crédito para apresentar linhas e quantidades atuais. */
export async function fetchDocumentDetail(
  prisma: PrismaClient,
  docId: string,
  kind: DocumentKind
) {
  const { provider } = await loadInvoicingConfig(prisma);
  return callProvider(() => provider.getDocument(docId, kind));
}

/** Quantidades já creditadas por linha no documento original, segundo o
 * serviço de faturação — inclui NCs emitidas fora desta app. */
export async function fetchDocumentCreditNotes(
  prisma: PrismaClient,
  docId: string,
  kind: DocumentKind
) {
  const { provider } = await loadInvoicingConfig(prisma);
  if (!provider.listCreditNotes) {
    throw new AppError("INVOICING_CAPABILITY_UNAVAILABLE");
  }
  return callProvider(
    () => provider.listCreditNotes?.(docId, kind) ?? Promise.resolve(null)
  );
}

export async function fetchDocumentPdf(
  prisma: PrismaClient,
  docId: string,
  kind: DocumentKind
): Promise<Buffer> {
  const { provider } = await loadInvoicingConfig(prisma);
  const pdf = await callProvider(() => provider.getDocumentPdf(docId, kind));
  if (!pdf.bytes) {
    throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
  }
  return Buffer.from(pdf.bytes);
}

/** Opções do momento de fecho (ecrã «Faturar»). */
export interface IssueInvoiceOptions {
  /** Desconto global sobre o total — percentagem (0-100) ou valor absoluto
   * em euros, aplicado no documento do fornecedor. */
  discount?: { valueType: "percentage" | "absolute"; value: number };
  /** Utilizador que emite — para a auditoria da resolução de rascunhos. */
  userId?: string;
}

/** O método de pagamento vai nas observações — nem todos os fornecedores
 * têm campo próprio na fatura para o documento liquidado emitido aqui. */
const PAYMENT_METHOD_PT: Record<string, string> = {
  CARD: "cartão",
  CASH: "dinheiro",
  MB_WAY: "MB Way",
  MULTIBANCO: "Multibanco",
  OTHER: "outro",
  TRANSFER: "transferência",
};

function paymentMethodsObservation(
  methods: (string | undefined)[]
): string | undefined {
  const labels = [
    ...new Set(methods.filter((m): m is string => Boolean(m))),
  ].map((m) => PAYMENT_METHOD_PT[m] ?? m.toLowerCase());
  if (labels.length === 0) {
    return;
  }
  return `Pagamento recebido em ${labels.join(" e ")}.`;
}

/** Desconto em cêntimos sobre o total bruto, para a verificação do saldo:
 * o operador regista pagamentos contra o total COM desconto, por isso a
 * exigência de saldo zero mede-se contra esse valor. */
function discountedTotalCents(
  totalCents: number,
  discount: IssueInvoiceOptions["discount"]
): number {
  if (!discount) {
    return totalCents;
  }
  if (discount.valueType === "percentage") {
    return totalCents - Math.round((totalCents * discount.value) / 100);
  }
  // desconto absoluto nunca leva o total abaixo de zero — senão a
  // verificação do saldo passava sem pagamento nenhum.
  return Math.max(0, totalCents - Math.round(discount.value * 100));
}

export async function issueInvoiceForSale(
  prisma: PrismaClient,
  saleId: string,
  log: FastifyBaseLogger,
  options: IssueInvoiceOptions = {}
): Promise<IssuedInvoice> {
  const claimKey = `sale:${saleId}`;
  const recoveryRetry = beginIssuanceClaim(claimKey);
  let ambiguousFailure = false;
  let definiteFailure = false;
  try {
    const sale = await prisma.sale.findUnique({
      include: {
        customer: { select: customerOperationalSelect },
        items: true,
        payments: { select: { amount: true, method: true } },
      },
      where: { id: saleId },
    });
    if (!sale) {
      throw new AppError("SALE_NOT_FOUND");
    }
    if (sale.invoiceDocId) {
      throw new AppError("ALREADY_INVOICED");
    }
    if (sale.items.length === 0) {
      throw new AppError("VALIDATION_ERROR");
    }
    const lines: InvoiceLine[] = sale.items.map((i) => ({
      itemCode: i.itemCode,
      lineType: "product" as const,
      marginScheme: i.taxExemptionReason === "M13" || Boolean(i.tradeInId),
      name: i.name,
      quantity: i.quantity,
      unitPriceGrossCents: Math.round(Number(i.unitPrice) * 100),
    }));
    const settings = await getOrCreateShopSettings(prisma);
    const discount = capDiscountToNetTotal(
      lines,
      options.discount,
      normalVatRatePercent(settings.fiscalRegion)
    );

    // Mesma regra da reparação: a FS/FR certifica o total — venda por
    // receber não se fatura como liquidada.
    assertNoBalanceDue(
      discountedTotalCents(
        sale.items.reduce(
          (sum, i) => sum + Math.round(Number(i.lineTotal) * 100),
          0
        ),
        discount
      ),
      0,
      sale.payments.reduce(
        (sum, pay) => sum + Math.round(Number(pay.amount) * 100),
        0
      )
    );

    const issued = await issueDocument(prisma, log, {
      customer: sale.customer,
      lines,
      idempotencyKey: claimKey,
      payments: sale.payments.map((pay) => ({
        amount: Number(pay.amount),
        method: pay.method,
      })),
      preferRecovery: recoveryRetry,
      reference: sale.saleCode,
      discount,
      observations: paymentMethodsObservation(
        sale.payments.map((pay) => pay.method)
      ),
    });

    await persistIssuedInvoice({
      docId: issued.docId,
      log,
      ref: sale.saleCode,
      writeDocIdOnly: () =>
        prisma.sale.update({
          data: {
            invoiceDocId: issued.docId,
            invoiceDocType: issued.docType,
            invoiceSettlementOutcomeUnknown: issued.settlementOutcomeUnknown,
            invoiceSettlementPending: issued.settled === false,
          },
          where: { id: sale.id },
        }),
      writeFull: () =>
        prisma.sale.update({
          data: {
            invoiceDocId: issued.docId,
            invoiceDocType: issued.docType,
            invoiceNumber: issued.number,
            invoicePermalink: issued.permalink,
            invoiceSettlementOutcomeUnknown: issued.settlementOutcomeUnknown,
            invoiceSettlementPending: issued.settled === false,
            invoiceTaxRate: issued.taxRate,
            invoicedAt: new Date(),
          },
          where: { id: sale.id },
        }),
    });
    return issued;
  } catch (err) {
    ambiguousFailure = isAmbiguousIssuanceFailure(err);
    if (ambiguousFailure) {
      holdAndThrowOutcomeUnknown(err, claimKey, log);
    }
    definiteFailure = true;
    throw err;
  } finally {
    finishIssuanceClaim(claimKey, {
      ambiguousFailure,
      definiteFailure,
      recoveryRetry,
    });
  }
}

function isAmbiguousIssuanceFailure(err: unknown): boolean {
  return (
    isAmbiguousProviderFailure(err) ||
    (isAppError(err) && err.code === "INVOICING_OUTCOME_UNKNOWN")
  );
}

/** Um AppError OUTCOME_UNKNOWN lançado a montante (ex.: customer_sync com
 * rascunho pendente) é por natureza uma falha ambígua — segue com os
 * details intactos; os restantes são reembrulhados no código próprio. */
function holdAndThrowOutcomeUnknown(
  err: unknown,
  claimKey: string,
  log: FastifyBaseLogger
): never {
  // Sem o erro inteiro: upstream e mensagens de campo podem ecoar dados
  // do cliente — o log fica-se pela classificação estável.
  const cause = providerErrorCause(err);
  log.error(
    {
      claimKey,
      errKind: cause?.kind ?? (isAppError(err) ? err.code : "unknown"),
      fields: cause
        ? cause.fields.map((f) => normalizeProviderField(f.field))
        : [],
      providerStatus: cause?.providerStatus ?? null,
    },
    "invoice issue outcome unknown — check the invoicing provider before retrying; financial mutations blocked while recovery is pending"
  );
  holdAmbiguousIssuanceClaim(claimKey);
  if (isAppError(err) && err.code === "INVOICING_OUTCOME_UNKNOWN") {
    throw err;
  }
  // Código próprio → a UI distingue "verificar provider" de "falhou".
  throw new AppError("INVOICING_OUTCOME_UNKNOWN");
}

function taxRateName(config: { taxName?: string | null }): string {
  return config.taxName ?? "IVA23";
}

/** Pré-voo do caminho autorizado: rascunho pendente de emissão
 * interrompida. Só conta como igual se tiver as MESMAS linhas (código,
 * quantidade, preço unitário sem IVA como foi enviado, taxa), o mesmo
 * total líquido e o MESMO desconto — igual segue e a recuperação
 * finaliza-o e adota-o; diferente é descartado no provider e emite-se
 * documento novo. Se o descarte falhar, NADA é emitido — nunca podem
 * ficar dois documentos. A auditoria da conclusão é escrita pelo chamador
 * DEPOIS da adoção; a do descarte fica aqui, após confirmação. */
/** Comparação linha a linha na base líquida — o documento guarda preços sem
 * IVA com 4 casas, por isso as linhas da reparação convertem-se antes de
 * comparar; o total admite 1 cêntimo de arredondamento. */
function compareDraftLines(input: {
  discount?: { value: number; valueType: "percentage" | "absolute" } | null;
  draftEntity: ExternalDocument | undefined;
  lines: InvoiceLine[];
  providerId: string;
  shopTaxName: string;
  shopTaxRatePercent: number;
  useLineDiscounts: boolean;
  zeroRatedTaxName?: string | null;
}): {
  draftLineCount: number;
  draftNetTotal: number;
  jobLineCount: number;
  jobNetTotal: number;
  sameDiscount: boolean;
  sameLines: boolean;
  sameTax: boolean;
  sameTotal: boolean;
} {
  const {
    discount,
    draftEntity,
    lines,
    providerId,
    shopTaxName,
    shopTaxRatePercent,
    useLineDiscounts,
    zeroRatedTaxName,
  } = input;
  const finite = (value: unknown): number | null => {
    if (value === null || value === undefined || value === "") {
      return null;
    }
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const normalizedText = (value: unknown) =>
    String(value ?? "")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
  const lineRatePercent = (li: InvoiceLine) =>
    li.marginScheme ? 0 : shopTaxRatePercent;
  const lineTax = (li: InvoiceLine) => {
    if (!li.marginScheme) {
      return shopTaxName;
    }
    return providerId === "moloni"
      ? ""
      : (zeroRatedTaxName ?? ZERO_RATED_TAX_NAME);
  };
  const lineDescription = (li: InvoiceLine) =>
    (li.marginScheme
      ? `${li.name} — ${MARGIN_EXEMPTION_MENTION}`
      : li.name
    ).slice(0, 200);
  const jobRows = lines
    .map((li) => {
      const unitNet = netUnitPriceEuros(
        li.unitPriceGrossCents,
        lineRatePercent(li)
      );
      const identity = useLineDiscounts
        ? lineDescription(li)
        : li.itemCode?.trim() || "ART-GENERICO";
      const base = [
        normalizedText(identity),
        String(li.quantity),
        unitNet.toFixed(4),
      ].join("|");
      return {
        base,
        quantity: li.quantity,
        taxName: lineTax(li),
        taxRate: lineRatePercent(li),
        unitNet,
      };
    })
    .sort((a, b) => a.base.localeCompare(b.base));
  const draftItems = draftEntity?.lines ?? [];
  const draftRows = draftItems
    .map((item) => {
      const quantity = finite(item.quantity) ?? 0;
      const unitNet = finite(item.unitPriceNet) ?? 0;
      const identity = useLineDiscounts ? item.description : item.itemCode;
      const base = [
        normalizedText(identity),
        String(quantity),
        unitNet.toFixed(4),
      ].join("|");
      return {
        base,
        discount: finite(item.discount),
        quantity,
        taxName: String(item.taxName ?? ""),
        taxRate: finite(item.taxRateValue),
        unitNet,
      };
    })
    .sort((a, b) => a.base.localeCompare(b.base));

  const sameLines =
    draftRows.length === jobRows.length &&
    draftRows.every((row, index) => row.base === jobRows[index]?.base);
  const taxMatches = (
    draft: (typeof draftRows)[number],
    job: (typeof jobRows)[number]
  ) => {
    if (!useLineDiscounts) {
      // InvoiceXpress: mantém a comparação textual anterior — o imposto é
      // gravado pelo nome na conta do serviço.
      return draft.taxName === job.taxName;
    }
    // Moloni: o nome do imposto pode variar («IVA Normal», «IVA23», id
    // numérico). A taxa devolvida na linha é a identidade fiscal estável;
    // sem taxa, isenção e nome normalizado são o fallback.
    if (draft.taxRate !== null) {
      return Math.abs(draft.taxRate - job.taxRate) <= 0.0001;
    }
    if (job.taxRate === 0) {
      return true;
    }
    return normalizedText(draft.taxName) === normalizedText(job.taxName);
  };
  const sameTax =
    draftRows.length === jobRows.length &&
    draftRows.every((row, index) => {
      const job = jobRows[index];
      return job !== undefined && taxMatches(row, job);
    });

  const jobNetTotal = jobRows.reduce(
    (sum, row) => sum + row.unitNet * row.quantity,
    0
  );
  const draftNetTotal = draftRows.reduce(
    (sum, row) => sum + row.unitNet * row.quantity,
    0
  );
  const expectedLineDiscountPercent = (() => {
    if (!discount || discount.value <= 0) {
      return 0;
    }
    if (discount.valueType === "percentage") {
      return discount.value;
    }
    return jobNetTotal === 0 ? 0 : (discount.value / jobNetTotal) * 100;
  })();
  const round2 = (value: number) =>
    Math.round((value + Number.EPSILON) * 100) / 100;
  const sameDiscount = (() => {
    if (!useLineDiscounts) {
      return true;
    }
    if (draftRows.every((row) => row.discount !== null)) {
      return draftRows.every(
        (row) =>
          Math.abs((row.discount ?? 0) - expectedLineDiscountPercent) <= 0.0001
      );
    }
    // A Cloud ainda não expõe `products[].discount` na leitura normalizada.
    // Como a app aplica sempre a mesma percentagem a todas as linhas no
    // Moloni, o total líquido depois do desconto prova a percentagem sem
    // adivinhar descontos linha a linha. A tolerância cobre o arredondamento
    // por linha a cêntimos feito pelo serviço de faturação.
    const documentNet = finite(draftEntity?.netTotal);
    if (documentNet === null || draftNetTotal <= 0) {
      return false;
    }
    const expectedNet = jobRows.reduce(
      (sum, row) =>
        sum +
        round2(
          row.unitNet * row.quantity * (1 - expectedLineDiscountPercent / 100)
        ),
      0
    );
    return Math.abs(documentNet - expectedNet) <= 0.011;
  })();

  const grossTotalCents = lines.reduce(
    (sum, li) => sum + li.unitPriceGrossCents * li.quantity,
    0
  );
  // Moloni desconta ANTES do IVA, linha a linha, com cada líquido
  // arredondado a cêntimos. InvoiceXpress desconta no documento; aí o
  // cálculo anterior do total com desconto mantém-se inalterado.
  const expectedFinalTotal = useLineDiscounts
    ? jobRows.reduce((sum, row) => {
        const net = round2(
          row.unitNet * row.quantity * (1 - expectedLineDiscountPercent / 100)
        );
        return sum + net + round2((net * row.taxRate) / 100);
      }, 0)
    : discountedTotalCents(grossTotalCents, discount ?? undefined) / 100;
  const documentNet = finite(draftEntity?.netTotal);
  const documentTax = finite(draftEntity?.taxTotal);
  const sameTotal = (() => {
    if (documentNet !== null && documentTax !== null) {
      return Math.abs(documentNet + documentTax - expectedFinalTotal) <= 0.011;
    }
    if (useLineDiscounts) {
      // Com desconto, sem `taxTotal` não há como reconstruir o total final
      // depois da adoção. É melhor descartar este rascunho parcial do que
      // finalizar um documento que a releitura nunca conseguiria ligar.
      if (expectedLineDiscountPercent !== 0 && documentTax === null) {
        return false;
      }
      if (documentNet === null) {
        return (
          expectedLineDiscountPercent === 0 &&
          Math.abs(draftNetTotal - jobNetTotal) <= 0.011
        );
      }
      const expectedNet = jobRows.reduce(
        (sum, row) =>
          sum +
          round2(
            row.unitNet * row.quantity * (1 - expectedLineDiscountPercent / 100)
          ),
        0
      );
      return Math.abs(documentNet - expectedNet) <= 0.011;
    }
    return Math.abs(draftNetTotal - jobNetTotal) <= 0.011;
  })();

  return {
    draftLineCount: draftRows.length,
    draftNetTotal,
    jobLineCount: jobRows.length,
    jobNetTotal,
    sameDiscount,
    sameLines,
    sameTax,
    sameTotal,
  };
}

/** Desconto do rascunho tem de coincidir com o pedido — ambos nulos/zero
 * contam como iguais; caso contrário tipo e valor comparam-se à décima de
 * milésima. */
function draftDiscountMatches(
  draftDiscount: { value: number; valueType: "percentage" | "absolute" } | null,
  discount: { value: number; valueType: "percentage" | "absolute" } | null
): boolean {
  if (draftDiscount === null) {
    return !(discount && discount.value > 0);
  }
  return (
    discount != null &&
    draftDiscount.valueType === discount.valueType &&
    Math.abs(draftDiscount.value - discount.value) <= 0.0001
  );
}

async function auditDiscardedDraft(
  prisma: PrismaClient,
  jobId: string,
  draftId: string,
  input: {
    draftLineCount: number;
    jobLineCount: number;
    reason: "lines" | "total" | "discount" | "tax";
  },
  userId?: string
): Promise<void> {
  if (!userId) {
    return;
  }
  await createAuditLog(prisma, {
    action: AuditAction.INVOICE_DRAFT_RESOLVED,
    jobId,
    metadata: {
      draftId,
      draftLineCount: input.draftLineCount,
      jobLineCount: input.jobLineCount,
      reason: input.reason,
      resolution: "discarded",
    },
    userId,
  }).catch(() => {
    // auditoria best-effort
  });
}

function missingMoloniTaxSelection(config: {
  provider: InvoicingProvider;
  taxExternalId: string;
}): boolean {
  return config.provider.provider === "moloni" && !config.taxExternalId;
}

async function zeroRatedTaxNameForDraft(
  provider: InvoicingProvider,
  lines: InvoiceLine[]
): Promise<string | null> {
  if (
    !(
      lines.some((line) => line.marginScheme) &&
      provider.provider === "invoicexpress"
    )
  ) {
    return null;
  }
  const zeroRatedTaxName = pickZeroRatedTaxName(
    await callProvider(() => provider.listTaxes())
  );
  if (!zeroRatedTaxName) {
    throw new AppError("INVOICING_REGION_TAX_MISSING", {
      context: "zero",
      taxName: "0 % (Isento)",
    });
  }
  return zeroRatedTaxName;
}

function draftDiscardReason(input: {
  sameDiscount: boolean;
  sameLines: boolean;
  sameTax: boolean;
}): "lines" | "total" | "discount" | "tax" {
  if (!input.sameLines) {
    return "lines";
  }
  if (!input.sameDiscount) {
    return "discount";
  }
  if (!input.sameTax) {
    return "tax";
  }
  return "total";
}

async function discardStaleDraftIfLinesChanged(
  log: FastifyBaseLogger,
  input: {
    claimKey: string;
    discount?: { value: number; valueType: "percentage" | "absolute" } | null;
    jobCode: string;
    jobId: string;
    lines: InvoiceLine[];
    possiblePriorDocument?: boolean;
    prisma: PrismaClient;
    userId?: string;
  }
): Promise<{
  config?: InvoicingConfigSnapshot;
  disallowDraftFinalization?: boolean;
  matchedDraft?: ExternalDocument;
  matchedDraftKind?: DocumentKind;
  matchedDraftId: string | null;
}> {
  const { claimKey, discount, jobCode, jobId, lines, prisma, userId } = input;
  let config: InvoicingConfigSnapshot | undefined;
  try {
    const preflightConfig = await loadInvoicingConfig(prisma, {
      preservePreCreateAmbiguity: input.possiblePriorDocument === true,
    });
    config = preflightConfig;
    if (missingMoloniTaxSelection(preflightConfig)) {
      // Sem imposto escolhido a tentativa vai falhar antes do create; não
      // pode descartar um rascunho que o operador ainda pode reconciliar.
      return {
        config: preflightConfig,
        disallowDraftFinalization: true,
        matchedDraftId: null,
      };
    }
    const kinds: DocumentKind[] = ["FR", "FS"];
    for (const kind of kinds) {
      const pending = await findIssuedDocument(
        preflightConfig.provider,
        kind,
        claimKey,
        jobCode
      );
      if (!(pending?.externalId && pending.state === "draft")) {
        continue;
      }
      const draftEntity = await callProvider(() =>
        preflightConfig.provider.getDocument(pending.externalId, kind)
      );
      // No InvoiceXpress as linhas da margem foram escritas com o imposto
      // de 0 % da conta; no Moloni saem só com o motivo de isenção, sem
      // imposto, por isso a conta Moloni não precisa de um imposto de 0 %.
      const zeroRatedTaxName = await zeroRatedTaxNameForDraft(
        preflightConfig.provider,
        lines
      );
      const useLineDiscounts =
        preflightConfig.provider.capabilities.lineDiscounts ??
        preflightConfig.provider.provider === "moloni";
      const comparison = compareDraftLines({
        discount: discount ?? null,
        draftEntity,
        lines,
        providerId: preflightConfig.provider.provider,
        shopTaxName: taxRateName(preflightConfig),
        shopTaxRatePercent: preflightConfig.ratePercent,
        useLineDiscounts,
        zeroRatedTaxName,
      });
      const {
        draftLineCount,
        draftNetTotal,
        jobLineCount,
        jobNetTotal,
        sameLines,
        sameTax,
        sameTotal,
      } = comparison;

      const sameDiscount = useLineDiscounts
        ? comparison.sameDiscount
        : draftDiscountMatches(
            draftEntity.globalDiscount ?? null,
            discount ?? null
          );

      if (sameLines && sameTotal && sameDiscount && sameTax) {
        log.info(
          { docId: pending.externalId },
          "pending invoice draft matches the job — finalizing and adopting"
        );
        return {
          config: preflightConfig,
          matchedDraft: draftEntity,
          matchedDraftId: String(pending.externalId),
          matchedDraftKind: kind,
        };
      }
      // Linhas, total ou desconto diferentes — o rascunho TEM de ser
      // descartado antes de emitir (um documento final nunca se apaga, mas
      // o rascunho sim). Se falhar, nada é emitido: dois documentos nunca
      // coexistem. Um serviço sem descarte seguro nunca recebe este endpoint:
      // fica pendente para reconciliação manual em vez de arriscar uma segunda
      // via fiscal.
      if (preflightConfig.provider.capabilities.supportsDiscard === false) {
        log.warn(
          { docId: pending.externalId },
          "stale recovered document cannot be discarded by this invoicing service — refusing emission"
        );
        throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
      }
      await withInvoicingWriteGuard(
        () =>
          acquireInvoicingWriteAuthorization(
            prisma,
            preflightConfig.provider,
            preflightConfig,
            {
              ambiguousOnFailure: true,
              preserveAmbiguity: input.possiblePriorDocument === true,
            }
          ),
        () =>
          callProvider(() =>
            preflightConfig.provider.discardDraftDocument(
              pending.externalId,
              kind
            )
          )
      );
      const reason = draftDiscardReason({ sameDiscount, sameLines, sameTax });
      log.warn(
        {
          docId: pending.externalId,
          draftLineCount,
          draftNetTotal,
          jobLineCount,
          jobNetTotal,
          reason,
        },
        "stale invoice draft discarded — draft no longer matches the job"
      );
      await auditDiscardedDraft(
        prisma,
        jobId,
        String(pending.externalId),
        { draftLineCount, jobLineCount, reason },
        userId
      );
      return { config: preflightConfig, matchedDraftId: null };
    }
    return { config: preflightConfig, matchedDraftId: null };
  } catch (preflightErr) {
    if (preflightErr instanceof AppError) {
      throw preflightErr;
    }
    log.warn(
      { err: preflightErr },
      "draft preflight failed — proceeding; recovery still prevents duplicates"
    );
  }
  return config ? { config, matchedDraftId: null } : { matchedDraftId: null };
}

// Validação leve ANTES do claim — os dados financeiros (pagamentos,
// depósito, linhas) só se leem DEPOIS de reclamada a marca, senão um
// pagamento removido entre a leitura e o bloqueio ainda contava para
// uma FR que o certificava. O claim em si é o bloqueio de emissão em curso:
// reclama a reparação ANTES de congelar as linhas. As mutações financeiras
// verificam esta marca (com TTL de 5 min para um encalhe por crash) e
// recusam-se enquanto ela existir — sem ela, uma peça adicionada durante a
// emissão ficava fora da fatura e bloqueada para sempre.
async function claimJobForIssuance(
  prisma: PrismaClient,
  jobId: string
): Promise<{ id: string; invoiceIssuingAt: Date | null; jobCode: string }> {
  const job = await prisma.job.findUnique({
    select: {
      id: true,
      invoiceDocId: true,
      invoiceIssuingAt: true,
      jobCode: true,
      status: true,
    },
    where: { id: jobId },
  });
  if (!job) {
    throw new AppError("JOB_NOT_FOUND");
  }
  if (job.invoiceDocId) {
    throw new AppError("ALREADY_INVOICED");
  }
  if (job.status === "CANCELLED") {
    throw new AppError("JOB_IN_TERMINAL_STATUS");
  }

  const claimed = await prisma.job.updateMany({
    data: { invoiceIssuingAt: new Date() },
    where: {
      id: jobId,
      invoiceDocId: null,
      status: { not: "CANCELLED" },
      OR: [
        { invoiceIssuingAt: null },
        {
          invoiceIssuingAt: {
            lt: new Date(Date.now() - ISSUING_LOCK_TTL_MS),
          },
        },
      ],
    },
  });
  if (claimed.count === 0) {
    const current = await prisma.job.findUnique({
      select: { status: true },
      where: { id: jobId },
    });
    if (current?.status === "CANCELLED") {
      throw new AppError("JOB_IN_TERMINAL_STATUS");
    }
    throw new AppError("ALREADY_INVOICED");
  }
  return job;
}

export async function issueInvoiceForJob(
  prisma: PrismaClient,
  jobId: string,
  log: FastifyBaseLogger,
  options: IssueInvoiceOptions = {}
): Promise<IssuedInvoice> {
  const claimKey = `job:${jobId}`;
  const memoryRecoveryRetry = beginIssuanceClaim(claimKey);
  let recoveryRetry = memoryRecoveryRetry;
  let ambiguousFailure = false;
  let definiteFailure = false;
  // Só se limpa a marca de emissão quando foi ESTA emissão que a reclamou —
  // uma tentativa concorrente recusada (count 0) não pode limpar a marca
  // da emissão que a detém, senão as linhas ficavam editáveis a meio.
  let lockAcquired = false;
  try {
    const job = await claimJobForIssuance(prisma, jobId);
    lockAcquired = true;
    // Uma marca durável expirada é evidência de uma tentativa anterior que
    // pode ter chegado ao fornecedor. O retry entra desde logo em modo de
    // recuperação: procura/adota pela referência antes de qualquer create e
    // uma falha definitiva desta tentativa não consome essa evidência.
    recoveryRetry = recoveryRetry || Boolean(job.invoiceIssuingAt);

    const [lockedJob, repairs, parts] = await Promise.all([
      prisma.job.findUnique({
        select: {
          customer: { select: customerOperationalSelect },
          depositAmount: true,
          payments: { select: { amount: true, method: true } },
        },
        where: { id: jobId },
      }),
      prisma.jobRepair.findMany({
        select: { itemCode: true, price: true, repairName: true },
        where: { jobId },
      }),
      prisma.jobPart.findMany({
        select: {
          itemCode: true,
          partName: true,
          quantity: true,
          taxExemptionReason: true,
          totalCost: true,
          tradeInId: true,
          unitPrice: true,
        },
        where: { jobId },
      }),
    ]);
    const lines = invoiceLinesFromJobRows(repairs, parts);
    if (lines.length === 0) {
      throw new AppError("VALIDATION_ERROR");
    }
    const settings = await getOrCreateShopSettings(prisma);
    const discount = capDiscountToNetTotal(
      lines,
      options.discount,
      normalVatRatePercent(settings.fiscalRegion)
    );

    // Cobrança antes de faturar: a FR/FS certifica o valor TOTAL do
    // documento — emitir com saldo em falta declarava ao fisco dinheiro
    // que não entrou (reparação de 200 € com 50 € de sinal saía como FR
    // liquidada de 200 €). Recusa com o valor em falta; o operador regista
    // o pagamento e emite de seguida. Adiantamentos/fatura por pagar são
    // FX8, propositadamente fora daqui.
    // O total é o das linhas de cobrança (repairs.price + parts.totalCost)
    // — a mesma fonte do computeJobBalance usado pelos pagamentos. Usar o
    // unitPrice arredondado das linhas da fatura exigia diferenças de
    // arredondamento que o registo de pagamentos recusa.
    assertNoBalanceDue(
      discountedTotalCents(
        repairs.reduce((sum, r) => sum + Math.round(Number(r.price) * 100), 0) +
          parts.reduce(
            (sum, pt) => sum + Math.round(Number(pt.totalCost) * 100),
            0
          ),
        discount
      ),
      Math.round(Number(lockedJob?.depositAmount ?? 0) * 100),
      (lockedJob?.payments ?? []).reduce(
        (sum, pay) => sum + Math.round(Number(pay.amount) * 100),
        0
      )
    );

    const linesTotalCents =
      repairs.reduce((sum, r) => sum + Math.round(Number(r.price) * 100), 0) +
      parts.reduce(
        (sum, pt) => sum + Math.round(Number(pt.totalCost) * 100),
        0
      );
    const preflight = await discardStaleDraftIfLinesChanged(log, {
      claimKey,
      discount: discount ?? null,
      jobCode: job.jobCode,
      jobId,
      lines,
      possiblePriorDocument: recoveryRetry,
      prisma,
      userId: options.userId,
    });

    const issued = await issueDocument(prisma, log, {
      customer: lockedJob?.customer ?? null,
      lines,
      idempotencyKey: claimKey,
      payments: (lockedJob?.payments ?? []).map((pay) => ({
        amount: Number(pay.amount),
        method: pay.method,
      })),
      config: preflight.config,
      possiblePriorDocument: recoveryRetry,
      draftPending: Boolean(preflight.matchedDraftId),
      disallowDraftFinalization: preflight.disallowDraftFinalization,
      matchedDraft: preflight.matchedDraft,
      matchedDraftKind: preflight.matchedDraftKind,
      preferRecovery: recoveryRetry,
      reference: job.jobCode,
      discount,
      observations: paymentMethodsObservation(
        (lockedJob?.payments ?? []).map((pay) => pay.method)
      ),
      trackDocumentDiscount: true,
    });

    // Documento adotado pela recuperação: o desconto persistido é o do
    // documento, nunca o de uma tentativa nova que não o criou.
    const effectiveDiscount =
      issued.adoptedDiscount === undefined
        ? discount
        : (issued.adoptedDiscount ?? undefined);
    const discountCents =
      linesTotalCents -
      discountedTotalCents(linesTotalCents, effectiveDiscount);

    await persistIssuedInvoice({
      docId: issued.docId,
      log,
      ref: job.jobCode,
      writeDocIdOnly: () =>
        prisma.job.update({
          data: {
            invoiceDiscountCents: discountCents,
            invoiceDocId: issued.docId,
            invoiceDocType: issued.docType,
            invoiceSettlementOutcomeUnknown: issued.settlementOutcomeUnknown,
            invoiceSettlementPending: issued.settled === false,
          },
          where: { id: job.id },
        }),
      writeFull: () =>
        prisma.job.update({
          data: {
            invoiceDiscountCents: discountCents,
            invoiceDocId: issued.docId,
            invoiceDocType: issued.docType,
            invoiceNumber: issued.number,
            invoicePermalink: issued.permalink,
            invoiceSettlementOutcomeUnknown: issued.settlementOutcomeUnknown,
            invoiceSettlementPending: issued.settled === false,
            invoiceTaxRate: issued.taxRate,
            invoicedAt: new Date(),
          },
          where: { id: job.id },
        }),
    });
    // Auditoria da conclusão do rascunho SÓ depois de o documento estar
    // adotado e persistido — registar antes podia mentir (ex.: a sincronização
    // do cliente falhar a seguir e o rascunho continuar por finalizar).
    if (
      preflight.matchedDraftId &&
      preflight.matchedDraftId === issued.docId &&
      options.userId
    ) {
      await createAuditLog(prisma, {
        action: AuditAction.INVOICE_DRAFT_RESOLVED,
        jobId,
        metadata: {
          draftId: preflight.matchedDraftId,
          resolution: "finalized",
        },
        userId: options.userId,
      }).catch(() => {
        // auditoria best-effort — não bloqueia a emissão já concluída
      });
    }
    return issued;
  } catch (err) {
    ambiguousFailure = isAmbiguousIssuanceFailure(err);
    if (ambiguousFailure) {
      holdAndThrowOutcomeUnknown(err, claimKey, log);
    }
    definiteFailure = true;
    throw err;
  } finally {
    finishIssuanceClaim(claimKey, {
      ambiguousFailure,
      definiteFailure,
      recoveryRetry,
    });
    // Libertar a marca de emissão em curso — sempre, mesmo em erro: um
    // erro definitivo não deve deixar a reparação bloqueada 5 minutos, e
    // um erro ambíguo fica protegido pelo hold em memória + recuperação.
    if (lockAcquired) {
      await prisma.job
        .updateMany({
          data: { invoiceIssuingAt: null },
          where: { id: jobId },
        })
        .catch(() => {
          // limpeza best-effort — um encalhe expira pelo TTL
        });
    }
  }
}
