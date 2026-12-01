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
import { assertNotDemoMode } from "../lib/demo.js";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import type { DbClient } from "../repositories/types.js";
import { issuingKeys } from "../utils/issuing-claims.js";
import { isModuleEnabled } from "../utils/modules.js";
import { dayRange } from "../utils/time-range.js";
import { createAuditLog } from "./audit.service.js";
import { taxRatePercentFromName } from "./margin.service.js";

/**
 * Faturação (módulo Pro "invoicing") — emissão de documentos fiscais via
 * InvoiceXpress. A conta e a API key pertencem à loja e ficam locais
 * (encriptadas como a AI key); a app chama a API diretamente — a cloud do
 * OficinaOS só controla o entitlement.
 *
 * Regra de documento: cliente com NIF → fatura-recibo (invoice_receipts);
 * sem NIF → fatura simplificada (simplified_invoices, "Consumidor final").
 * Preços da loja são finais (IVA incluído) — a API espera unit_price sem
 * IVA, por isso cada linha envia o valor líquido calculado da taxa.
 */

const MODULE = "invoicing";
const ACCOUNT_RE = /^[a-z0-9-]+$/i;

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
  /** FS liquidada no InvoiceXpress (a FR nasce sempre liquidada). false =
   * a liquidação falhou e convém confirmar no backoffice do provider. */
  settled: boolean;
  /** Percentagem de IVA usada nas linhas do documento (23 = 23%). */
  taxRate: number | null;
}

interface InvoiceLine {
  itemCode?: string | null;
  marginScheme?: boolean;
  name: string;
  quantity: number;
  taxName?: string;
  unitPriceGrossCents: number;
}

/** Preço unitário sem IVA exatamente como é serializado para a API v2. */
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
 * InvoiceXpress impõe a um desconto absoluto global. */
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
  cloudEntitlements: unknown;
  cloudSyncedAt: Date | null;
  fiscalRegion?: string | null;
  invoicingAccount: string | null;
  invoicingApiKeyEncrypted: string | null;
  invoicingEnabled: boolean;
  invoicingTaxName: string;
}

interface IxDocument {
  before_taxes?: number | string | null;
  id?: number;
  inverted_sequence_number?: string | null;
  items?: Array<{
    tax?: { name?: string | null; value?: number | null } | null;
  }>;
  permalink?: string | null;
  state?: string;
  taxes?: number | string | null;
}

async function loadInvoicingConfig(prisma: PrismaClient): Promise<{
  account: string;
  apiKey: string;
  ratePercent: number;
  taxName: string;
}> {
  const settings = (await getOrCreateShopSettings(
    prisma
  )) as unknown as SettingsLike;
  // Aqui a cache É a enforcement — a chamada ao InvoiceXpress não passa
  // pela cloud, por isso a lista tem de estar fresca (isModuleEnabled
  // aplica o TTL de 24h à última sync).
  if (!isModuleEnabled(settings, MODULE)) {
    throw new AppError("CLOUD_MODULE_REQUIRED");
  }
  if (!settings.invoicingEnabled) {
    throw new AppError("INVOICING_NOT_CONFIGURED");
  }
  const account = settings.invoicingAccount?.trim() ?? "";
  const apiKey = settings.invoicingApiKeyEncrypted
    ? decryptSecret(settings.invoicingApiKeyEncrypted)
    : "";
  if (!(ACCOUNT_RE.test(account) && apiKey)) {
    throw new AppError("INVOICING_NOT_CONFIGURED");
  }
  return {
    account,
    apiKey,
    ratePercent: normalVatRatePercent(settings.fiscalRegion),
    taxName: expectedInvoicingTaxName(
      settings.fiscalRegion,
      settings.invoicingTaxName
    ),
  };
}

/** "IVA23" → 0.23 (fração). Nomes desconhecidos usam a taxa continental. */
function taxRate(taxName: string): number {
  return taxRatePercentFromName(taxName) / 100;
}

// A data fiscal de emissão é a do dia civil da loja, não a do fuso do
// processo — um contentor em UTC emitia com a data errada perto da
// meia-noite de Lisboa.
function toDateString(d: Date, tz: string): string {
  const [y, m, dd] = dayRange(tz, d).date.split("-");
  return `${dd}/${m}/${y}`;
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

/** Erro do InvoiceXpress em formato legível — campo + mensagem do provider. */
export interface IxFieldError {
  field: string | null;
  message: string;
}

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

function providerFailure(
  status: number,
  body: Record<string, unknown> | null
): AppError {
  return new AppError("INVOICING_PROVIDER_FAILED", {
    ambiguous: status >= 500 || undefined,
    ixErrors: parseIxErrors(body),
    providerStatus: status,
    upstream: body?.errors,
  });
}

async function ixFetch(
  account: string,
  apiKey: string,
  path: string,
  init: { method?: string; body?: unknown } = {}
): Promise<IxDocument> {
  assertNotDemoMode();
  const res = await fetch(
    `https://${account}.app.invoicexpress.com${path}?api_key=${encodeURIComponent(apiKey)}`,
    {
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      headers: { "content-type": "application/json" },
      method: init.method ?? "GET",
      signal: AbortSignal.timeout(15_000),
    }
  ).catch(() => null);
  if (!res) {
    // Timeout/rede: resultado ambíguo — o provider pode ter criado o doc.
    throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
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
  return ((body?.[docKey(path)] ?? body?.invoice ?? body) as IxDocument) ?? {};
}

/**
 * Emite o documento: cria rascunho → finaliza (fica pago para FR). Devolve
 * refs para persistir no Sale/Job — a persistência é do caller.
 */
interface IxClient {
  email?: string;
  fiscal_id?: string;
  id?: number;
  name?: string;
}

/** Envelope da API v2 para clientes. */
function clientEnvelope(body: unknown): IxClient | null {
  const b = body as Record<string, unknown> | null;
  return (b?.client ?? null) as IxClient | null;
}

async function ixRaw(
  account: string,
  apiKey: string,
  path: string,
  init: { method?: string; body?: unknown } = {}
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  assertNotDemoMode();
  const res = await fetch(
    `https://${account}.app.invoicexpress.com${path}${
      path.includes("?") ? "&" : "?"
    }api_key=${encodeURIComponent(apiKey)}`,
    {
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      headers: { "content-type": "application/json" },
      method: init.method ?? "GET",
      signal: AbortSignal.timeout(15_000),
    }
  ).catch(() => null);
  if (!res) {
    throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
  }
  const body = (await res.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  return { body, status: res.status };
}

const norm = (v: string | null | undefined): string => (v ?? "").trim();

interface IxTax {
  name?: string;
  value?: string | number;
}

/**
 * Antes de emitir confirma-se que a conta tem o imposto normal da região
 * fiscal. Sem esta validação o InvoiceXpress aplicava o imposto por omissão
 * quando o nome não existia — uma fatura fiscalmente errada saía como se
 * estivesse certa. A emissão falha fechada, antes de criar qualquer rascunho.
 */
/** O imposto de 0 % escolhe-se pelo VALOR na lista da conta — as contas
 * InvoiceXpress de origem chamam-lhe «Isento», não «IVA0». Preferência:
 * «Isento», depois «IVA0», depois o primeiro imposto com 0 %. */
function pickZeroRatedTaxName(taxes: IxTax[]): string | null {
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

async function fetchAccountTaxes(
  account: string,
  apiKey: string
): Promise<IxTax[]> {
  let res: { status: number; body: Record<string, unknown> | null };
  try {
    res = await ixRaw(account, apiKey, "/taxes.json");
  } catch (err) {
    // Esta leitura acontece antes de criar qualquer rascunho: mesmo um
    // timeout é uma falha normal, nunca uma «emissão ambígua».
    if (isAppError(err) && err.code === "INVOICING_PROVIDER_FAILED") {
      throw new AppError("INVOICING_PROVIDER_FAILED", {
        ixErrors: err.details?.ixErrors,
        providerStatus: err.details?.providerStatus,
        upstream: err.details?.upstream,
      });
    }
    throw err;
  }
  if (res.status !== 200) {
    throw new AppError("INVOICING_PROVIDER_FAILED", {
      providerStatus: res.status,
    });
  }
  return Array.isArray(res.body?.taxes) ? (res.body.taxes as IxTax[]) : [];
}

async function assertRegionalTaxExists(
  account: string,
  apiKey: string,
  taxName: string,
  ratePercent: number,
  requireZeroRated = false
): Promise<string | null> {
  const taxes = await fetchAccountTaxes(account, apiKey);
  const found = taxes.find(
    (tax) => norm(tax.name).toLowerCase() === taxName.toLowerCase()
  );
  const value = Number(found?.value);
  if (
    !(found && Number.isFinite(value) && Math.abs(value - ratePercent) < 0.001)
  ) {
    throw new AppError("INVOICING_REGION_TAX_MISSING", { taxName });
  }
  if (!requireZeroRated) {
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
 * T5 — o cliente OFX-<id> no InvoiceXpress tem de refletir os dados atuais
 * da app: sem este passo, mudar o nome na app e faturar de novo emitia o
 * documento com o nome ANTIGO (os dados do documento são ignorados quando
 * o cliente já existe pelo código). Exceção AT: se o NIF mudou depois de
 * já haver documentos, não se altera lá — recusa-se a emissão com erro
 * claro. «Consumidor final» (CF) nunca é tocado.
 */
const GENERIC_NIF = "999999990";

/** Uma emissão encalhada (crash a meio) deixa de bloquear passado este tempo. */
const ISSUING_LOCK_TTL_MS = 5 * 60 * 1000;
const MAX_CLIENT_SUFFIX = 20;

/**
 * T5 — o cliente no InvoiceXpress tem de refletir os dados atuais da app.
 * Regra do NIF (faturação certificada): NUNCA se altera o NIF de uma
 * entidade que já tem documentos — o SAF-T ficaria inconsistente. Em vez
 * disso:
 *  - NIF remoto vazio ou genérico (999999990) → PUT atualiza-o;
 *  - NIF real diferente → cria-se um cliente NOVO com código sufixado
 *    (OFX-<id>-2, -3, …) e o NIF atual; esse código fica guardado na app
 *    (invoicingClientCode) e é usado nesta e nas próximas emissões.
 * «Consumidor final» (CF) nunca é tocado.
 *
 * Devolve o código de cliente a usar no documento.
 */
interface ProbeOutcome {
  action: "use" | "next-suffix";
  code: string;
  emailRefused?: boolean;
}

/** Atualiza os dados de contacto (e o NIF, só quando gravável) se divergem. */
async function updateIxClientIfStale(
  account: string,
  apiKey: string,
  remote: IxClient & { id: number },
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
  const put = (withEmail: boolean) =>
    ixRaw(account, apiKey, `/clients/${remote.id}.json`, {
      body: {
        client: {
          // string vazia limpa o campo no provider — omitir (undefined)
          // conservava o valor antigo e cada emissão futura repetia GET+PUT.
          email: withEmail ? norm(customer.email) : undefined,
          fiscal_id: nifToWrite,
          name: customer.name,
        },
      },
      method: "PUT",
    });
  const updated = await put(true);
  if (updated.status === 200) {
    return { emailRefused: false };
  }
  // T13: se o provider recusa SÓ o email (ex.: «Email com formato
  // inválido»), repete sem ele — a emissão prossegue e o operador é
  // avisado para corrigir o email na ficha do cliente.
  const ixErrors = parseIxErrors(updated.body);
  if (updated.status === 422 && isOnlyEmailError(ixErrors)) {
    const retried = await put(false);
    if (retried.status === 200) {
      return { emailRefused: true };
    }
    throw providerFailure(retried.status, retried.body);
  }
  throw providerFailure(updated.status, updated.body);
}

/**
 * Sonda um código candidato e decide: usar este cliente, ou subir para o
 * sufixo seguinte (NIF real divergente — nunca se altera o NIF de uma
 * entidade com documentos, o SAF-T ficaria inconsistente).
 */
async function probeCandidate(
  account: string,
  apiKey: string,
  code: string,
  baseCode: string,
  customer: InvoiceCustomer,
  localNif: string
): Promise<ProbeOutcome> {
  const found = await ixRaw(
    account,
    apiKey,
    `/clients/find-by-code.json?client_code=${encodeURIComponent(code)}`
  );
  if (found.status === 404) {
    // Não existe neste código. Um código sufixado é criado explicitamente
    // com os dados completos (o base fica para a criação automática).
    if (code !== baseCode) {
      const createdClient = await createIxClient(
        account,
        apiKey,
        code,
        customer,
        localNif
      );
      return { action: "use", code, emailRefused: createdClient.emailRefused };
    }
    return { action: "use", code };
  }
  if (found.status !== 200) {
    throw new AppError("INVOICING_PROVIDER_FAILED", {
      providerStatus: found.status,
    });
  }
  const remote = clientEnvelope(found.body);
  if (!remote?.id) {
    return { action: "use", code };
  }
  const remoteNif = norm(remote.fiscal_id);
  const nifWritable = remoteNif === "" || remoteNif === GENERIC_NIF;
  if (!(nifWritable || remoteNif === localNif)) {
    return { action: "next-suffix", code: nextSuffixCode(baseCode, code) };
  }
  const nifToWrite =
    nifWritable && remoteNif !== localNif ? localNif : undefined;
  const { emailRefused } = await updateIxClientIfStale(
    account,
    apiKey,
    { ...remote, id: remote.id },
    customer,
    nifToWrite
  );
  return { action: "use", code, emailRefused };
}

/**
 * T5 — o cliente no InvoiceXpress tem de refletir os dados atuais da app.
 * Regra do NIF (faturação certificada): NUNCA se altera o NIF de uma
 * entidade que já tem documentos — o SAF-T ficaria inconsistente. Em vez
 * disso:
 *  - NIF remoto vazio ou genérico (999999990) → PUT atualiza-o;
 *  - NIF real diferente → cria-se um cliente NOVO com código sufixado
 *    (OFX-<id>-2, -3, …) e o NIF atual; esse código fica guardado na app
 *    (invoicingClientCode) e é usado nesta e nas próximas emissões.
 * «Consumidor final» (CF) nunca é tocado.
 *
 * Devolve o código de cliente a usar no documento.
 */
async function syncIxClient(
  prisma: PrismaClient,
  account: string,
  apiKey: string,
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
    account,
    apiKey,
    baseCode,
    baseCode,
    customer,
    localNif
  );
  if (baseOutcome.action === "use") {
    await persistIxCode(prisma, customer, baseCode, baseCode);
    return { code: baseCode, emailRefused: baseOutcome.emailRefused === true };
  }
  // O base tem um NIF real diferente — segue-se a cadeia de sufixos DESDE
  // o primeiro: cada código guarda o NIF com que foi criado, e voltar a um
  // NIF anterior reutiliza o cliente que já o tem em vez de criar outro.
  let code = baseOutcome.code;

  for (let attempt = 0; attempt < MAX_CLIENT_SUFFIX; attempt += 1) {
    const outcome = await probeCandidate(
      account,
      apiKey,
      code,
      baseCode,
      customer,
      localNif
    );
    if (outcome.action === "use") {
      await persistIxCode(prisma, customer, outcome.code, baseCode);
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

async function createIxClient(
  account: string,
  apiKey: string,
  code: string,
  customer: InvoiceCustomer,
  localNif: string
): Promise<{ emailRefused: boolean }> {
  const payload = (includeEmail: boolean) => ({
    client: {
      code,
      email: includeEmail ? norm(customer.email) : undefined,
      fiscal_id: localNif,
      name: customer.name,
    },
  });
  const created = await ixRaw(account, apiKey, "/clients.json", {
    body: payload(true),
    method: "POST",
  });
  if (created.status === 200 || created.status === 201) {
    return { emailRefused: false };
  }
  // T13: o email recusado na criação da ficha não pode impedir a emissão —
  // repete sem email e avisa o operador para corrigir a ficha.
  const ixErrors = parseIxErrors(created.body);
  if (
    created.status === 422 &&
    ixErrors.length > 0 &&
    isOnlyEmailError(ixErrors) &&
    norm(customer.email)
  ) {
    const retried = await ixRaw(account, apiKey, "/clients.json", {
      body: payload(false),
      method: "POST",
    });
    if (retried.status === 200 || retried.status === 201) {
      return { emailRefused: true };
    }
    throw new AppError("INVOICING_PROVIDER_FAILED", {
      ixErrors: parseIxErrors(retried.body),
      providerStatus: retried.status,
    });
  }
  throw new AppError("INVOICING_PROVIDER_FAILED", {
    ixErrors,
    providerStatus: created.status,
  });
}

/** Guarda o código em uso no cliente da app — ou limpa-o ao voltar ao base. */
async function persistIxCode(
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
 * Recuperação de emissão ambígua: procura na primeira página do tipo de
 * documento um doc com o nosso proprietary_uid — ou, se a API não o
 * devolver na listagem, com a nossa referência (jobCode/saleCode são
 * únicos do nosso lado e viajam no campo reference do documento).
 */
async function findIssuedDocument(
  account: string,
  apiKey: string,
  docPath: string,
  uid: string,
  reference: string,
  strict = false
): Promise<IxDocument | null> {
  try {
    // O uid é único por loja mas a lista não tem filtro — páginas até
    // encontrar ou esgotar (cap generoso para não varrer o histórico todo).
    for (let page = 1; page <= 10; page += 1) {
      const res = await ixRaw(
        account,
        apiKey,
        `/${docPath}.json?per_page=50&page=${page}`
      );
      if (res.status !== 200) {
        if (strict) {
          throw new Error(`provider list returned ${res.status}`);
        }
        return null;
      }
      const docs = (res.body?.[docPath] ?? []) as Array<
        IxDocument & { proprietary_uid?: string; reference?: string }
      >;
      const found =
        docs.find((d) => d.proprietary_uid === uid) ??
        docs.find((d) => d.reference === reference) ??
        null;
      if (found) {
        return found;
      }
      if (docs.length < 50) {
        return null;
      }
    }
    // 10 páginas cheias sem encontrar o documento — a ausência não está
    // confirmada (pode haver mais páginas). Em modo estrito a recuperação
    // NÃO pode limpar a marca: trata como indeterminado.
    if (strict) {
      throw new Error("pagination cap reached before exhaustion");
    }
    return null;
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

/** T13: se o provider recusar só o email do cliente no create (cliente
 * novo no InvoiceXpress), repete sem o email e emite na mesma — um 422
 * não é ambíguo, o documento não chegou a existir. O proprietary_uid
 * torna a repetição segura (nunca cria um segundo documento). */
/** Relê o documento adotado e extrai o desconto que ele realmente tem.
 * `null` = leitura impossível — proíbe gravar o desconto do pedido novo
 * como se pertencesse ao documento. */
async function readAdoptedDiscount(
  account: string,
  apiKey: string,
  docPath: string,
  docId: unknown,
  log: FastifyBaseLogger
): Promise<IssuedInvoice["adoptedDiscount"]> {
  try {
    // A releitura acontece segundos depois do finalize — uma falha aqui é
    // quase sempre transitória; uma repetição cobre o caso comum.
    let reread: unknown;
    try {
      reread = await ixFetch(account, apiKey, `/${docPath}/${docId}.json`);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 400));
      reread = await ixFetch(account, apiKey, `/${docPath}/${docId}.json`);
    }
    const gd = (
      reread as {
        global_discount?: { value?: unknown; value_type?: unknown };
      }
    ).global_discount;
    if (
      gd &&
      (gd.value_type === "percentage" || gd.value_type === "absolute") &&
      typeof gd.value === "number"
    ) {
      return { value: gd.value, valueType: gd.value_type };
    }
    if (!gd) {
      // Campo ausente NÃO é prova de ausência de desconto: confirma-se
      // pelos totais — se o before_taxes bate com a soma das linhas, não
      // há desconto nenhum; caso contrário a leitura é inconclusiva e a
      // adoção fica ambígua em vez de gravar zero às cegas.
      const entity = reread as {
        before_taxes?: number | string | null;
        items?: Array<{ quantity?: unknown; unit_price?: unknown }>;
      };
      const beforeTaxes = Number(entity.before_taxes ?? Number.NaN);
      const itemsSum = (entity.items ?? []).reduce(
        (sum, item) =>
          sum + Number(item.unit_price ?? 0) * Number(item.quantity ?? 0),
        0
      );
      if (
        Number.isFinite(beforeTaxes) &&
        (entity.items ?? []).length > 0 &&
        Math.abs(beforeTaxes - itemsSum) <= 0.011
      ) {
        return { value: 0, valueType: "absolute" };
      }
      return null;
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

async function createWithEmailRetry({
  createCall,
  hasEmail,
  log,
  reference,
}: {
  createCall: (includeEmail?: boolean) => Promise<IxDocument>;
  hasEmail: boolean;
  log: FastifyBaseLogger;
  reference: string;
}): Promise<{ created: IxDocument; emailRefused: boolean }> {
  try {
    return { created: await createCall(), emailRefused: false };
  } catch (firstErr) {
    const firstDetails = (
      firstErr as {
        details?: {
          ambiguous?: boolean;
          ixErrors?: IxFieldError[];
          providerStatus?: number;
        };
      }
    )?.details;
    const emailOnly =
      hasEmail &&
      firstDetails?.providerStatus === 422 &&
      !firstDetails.ambiguous &&
      Array.isArray(firstDetails.ixErrors) &&
      firstDetails.ixErrors.length > 0 &&
      isOnlyEmailError(firstDetails.ixErrors);
    if (!emailOnly) {
      throw firstErr;
    }
    log.warn(
      { reference },
      "InvoiceXpress recusou o email no create — repetição sem email"
    );
    return { created: await createCall(false), emailRefused: true };
  }
}

/** Adoção de documento em recuperação ambígua: procura pelo uid, finaliza
 * o rascunho se preciso, relê o desconto real (reparações) e devolve o
 * documento adotado. */
async function adoptFoundDocument({
  account,
  apiKey,
  createEmailRefused,
  docPath,
  err,
  input,
  log,
  syncedEmailRefused,
}: {
  account: string;
  apiKey: string;
  createEmailRefused: boolean;
  docPath: string;
  err: unknown;
  input: {
    reference: string;
    proprietaryUid: string;
    trackDocumentDiscount?: boolean;
  };
  log: FastifyBaseLogger;
  syncedEmailRefused: boolean;
}): Promise<IssuedInvoice> {
  const found = await recoverOrThrow({
    account,
    apiKey,
    docPath,
    err,
    log,
    reference: input.reference,
    uid: input.proprietaryUid,
  });
  if (!found) {
    throw err;
  }
  // O documento adotado pode ser um RASCUNHO (se a falha aconteceu no
  // create): sem o finalizar, a app registava uma «fatura emitida» que
  // não vale fiscalmente e já não podia ser finalizada na app. Tenta
  // finalizar; se já estiver finalizado o provider recusa e seguimos —
  // o documento existe e é esse que interessa.
  // O rascunho não tem número nem link — quem os tem é o documento
  // finalizado, por isso a resposta do finalize é a fonte certa (com
  // fallback para o que o rascunho tiver).
  let finalizedMeta: IxDocument | null = null;
  try {
    finalizedMeta = await ixFetch(
      account,
      apiKey,
      `/${docPath}/${found.id}/change-state.json`,
      {
        body: { invoice: { state: "finalized" } },
        method: "PUT",
      }
    );
  } catch (finalizeErr) {
    log.info(
      { docId: found.id, err: finalizeErr },
      "recovered invoice finalize attempt failed — likely already finalized"
    );
  }
  // O documento adotado pode ter sido criado por uma tentativa com um
  // desconto diferente do pedido atual — gravar o desconto do pedido novo
  // deixava a contabilidade local diferente da fatura. Relê o documento
  // e usa o desconto que ele realmente tem; se a leitura falhar, null
  // proíbe gravar o desconto do pedido novo como se fosse do documento.
  // FX1: a taxa de IVA do documento adotado também fica congelada — a
  // releitura usa a mesma fonte do finalize com fallback para o rascunho.
  let recoveredDetails: IxDocument | null = null;
  try {
    recoveredDetails = await ixFetch(
      account,
      apiKey,
      `/${docPath}/${found.id}.json`
    );
  } catch (detailErr) {
    log.info(
      { docId: found.id, err: detailErr },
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
      { docId: found.id, state: observedState },
      "recovered document is not in a final state — refusing to adopt as issued"
    );
    throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
  }
  const adoptedDiscount = input.trackDocumentDiscount
    ? await readAdoptedDiscount(account, apiKey, docPath, found.id, log)
    : undefined;
  const taxSource = {
    ...found,
    ...(finalizedMeta ?? {}),
    ...(recoveredDetails ?? {}),
  };
  return {
    adoptedDiscount,
    docId: String(found.id),
    // O tipo certo é o da coleção onde o documento foi encontrado — o NIF
    // atual do cliente pode ter mudado depois da emissão.
    docType: docPath === "invoice_receipts" ? "FR" : "FS",
    emailRefused: syncedEmailRefused || createEmailRefused,
    number:
      finalizedMeta?.inverted_sequence_number ??
      recoveredDetails?.inverted_sequence_number ??
      found.inverted_sequence_number ??
      null,
    permalink:
      finalizedMeta?.permalink ??
      recoveredDetails?.permalink ??
      found.permalink ??
      null,
    // Documento adotado — o estado de liquidação é desconhecido; se já
    // foi recuperado finalizado, assume-se liquidável manualmente.
    settled: docPath !== "simplified_invoices",
    taxRate: recoveredTaxRatePercent(taxSource),
  };
}

const IVA_CODE_NAME = /^IVA\d+$/i;

function recoveredTaxRatePercent(doc: IxDocument): number | null {
  const beforeTaxes = Number(doc.before_taxes?.toString().trim() || Number.NaN);
  const taxes = Number(doc.taxes?.toString().trim() || Number.NaN);
  if (
    Number.isFinite(beforeTaxes) &&
    beforeTaxes > 0 &&
    Number.isFinite(taxes) &&
    taxes >= 0
  ) {
    return (taxes / beforeTaxes) * 100;
  }
  const itemValue = itemTaxRatePercent(doc);
  if (itemValue !== null) {
    return itemValue;
  }
  // Só se deriva a taxa do nome quando é um código IVA<n> completo — nomes
  // livres («Isento», «Isento IVA23» ou outro imposto de 0 % da conta)
  // caíam no fallback de 23 % de taxRatePercentFromName e marcavam uma
  // linha da margem a 23 %.
  const taxName = doc.items?.find((item) => item.tax?.name)?.tax?.name;
  return taxName && IVA_CODE_NAME.test(taxName)
    ? taxRatePercentFromName(taxName)
    : null;
}

function itemTaxRatePercent(doc: IxDocument): number | null {
  for (const item of doc.items ?? []) {
    const value = item.tax?.value;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return null;
}

async function issueDocument(
  prisma: PrismaClient,
  log: FastifyBaseLogger,
  input: {
    customer: InvoiceCustomer | null;
    lines: InvoiceLine[];
    proprietaryUid: string;
    reference: string;
    /** Desconto global sobre o total — `global_discount` da API v2. */
    discount?: { valueType: "percentage" | "absolute"; value: number };
    /** Observações impressas no documento — a v2 não tem campo próprio de
     * método de pagamento na fatura, por isso vai aqui. */
    observations?: string;
    /** Reparações persistem o desconto do documento — a adoção relê-o e
     * uma leitura impossível falha como ambíguo. Vendas não o usam. */
    trackDocumentDiscount?: boolean;
  }
): Promise<IssuedInvoice> {
  const { account, apiKey, ratePercent, taxName } =
    await loadInvoicingConfig(prisma);
  const hasTaxId = Boolean(input.customer?.taxId?.trim());
  const docPath = hasTaxId ? "invoice_receipts" : "simplified_invoices";
  const settings = await getOrCreateShopSettings(prisma);
  const date = toDateString(new Date(), resolveShopTimezone(settings));

  const hasMarginLines = input.lines.some((line) => line.marginScheme);
  // O cap do desconto absoluto é calculado UMA vez no caminho de emissão
  // (venda/reparação) com o mesmo snapshot de configuração usado no saldo,
  // na comparação de rascunhos e na persistência. Recalcular aqui com uma
  // segunda leitura da região podia divergir o valor do documento do valor
  // validado/persistido se a região mudasse a meio da emissão.
  const discount = input.discount;
  const zeroRatedTaxName = await assertRegionalTaxExists(
    account,
    apiKey,
    taxName,
    ratePercent,
    hasMarginLines
  );

  const synced = input.customer
    ? await syncIxClient(prisma, account, apiKey, input.customer)
    : { code: "CF", emailRefused: false };
  const clientCode = synced.code;

  const createCall = (includeEmail = true) =>
    ixFetch(account, apiKey, `/${docPath}.json`, {
      body: {
        invoice: {
          client: input.customer
            ? {
                code: clientCode,
                email:
                  includeEmail && input.customer.email
                    ? input.customer.email
                    : undefined,
                fiscal_id: input.customer.taxId?.trim() || undefined,
                name: input.customer.name,
              }
            : { code: "CF", name: "Consumidor final" },
          date,
          due_date: date,
          items: input.lines.map((l) => {
            const lineRate = l.marginScheme ? 0 : ratePercent;
            const itemCode = l.itemCode?.trim() || "ART-GENERICO";
            const description = l.marginScheme
              ? `${l.name} — ${MARGIN_EXEMPTION_MENTION}`.slice(0, 200)
              : l.name.slice(0, 200);
            return {
              // No InvoiceXpress o campo `name` da linha é o código único do
              // artigo/serviço; a designação legível vai na descrição.
              name: itemCode,
              code: itemCode,
              description,
              quantity: l.quantity,
              tax: {
                name: l.marginScheme
                  ? (zeroRatedTaxName ?? ZERO_RATED_TAX_NAME)
                  : taxName,
              },
              ...(l.marginScheme
                ? { tax_exemption: MARGIN_EXEMPTION_CODE }
                : {}),
              unit_price: (
                Math.round(
                  (l.unitPriceGrossCents / 100 / (1 + lineRate / 100)) * 10_000
                ) / 10_000
              ).toFixed(4),
            };
          }),
          observations:
            [
              hasMarginLines ? MARGIN_EXEMPTION_MENTION : null,
              input.observations || null,
            ]
              .filter(Boolean)
              .join("\n") || undefined,
          reference: input.reference,
          // https://invoicexpress.com/api-v2/invoices/create/ — desconto
          // global sobre o documento (percentagem ou valor absoluto).
          ...(discount
            ? {
                global_discount: {
                  value: discount.value,
                  value_type: discount.valueType,
                },
              }
            : {}),
          // O InvoiceXpress v2 documenta o motivo de isenção ao nível do
          // documento. Num documento misto, as linhas normais mantêm a sua
          // taxa regional; o M13 identifica a operação em regime da margem.
          tax_exemption: hasMarginLines ? MARGIN_EXEMPTION_CODE : undefined,
        },
        // Idempotência do lado do provider (API v2): um segundo documento
        // com o mesmo uid é recusado (409) — mesmo que o processo reinicie,
        // um retry nunca emite duas faturas. Documentado em
        // https://invoicexpress.com/api-v2/invoices/create
        proprietary_uid: input.proprietaryUid,
      },
      method: "POST",
    });

  // Recuperação de emissão ambígua: timeout/5xx ou o 409 de uid duplicado
  // significam que o documento PODE já existir no provider. Antes de
  // desistir (ou de um retry futuro), procura-o pelo proprietary_uid e
  // adota-o — nunca se emite um segundo documento fiscal às cegas.
  let created: IxDocument;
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
      account,
      apiKey,
      createEmailRefused,
      docPath,
      err,
      input,
      log,
      syncedEmailRefused: synced.emailRefused,
    });
  }

  const docId = created.id;
  if (!docId) {
    // 2xx sem id legível — o documento pode existir server-side.
    log.warn({ created }, "InvoiceXpress create returned no document id");
    throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
  }

  // A partir daqui o documento JÁ existe: qualquer falha no finalize é
  // ambígua para efeitos de retry, mesmo uma rejeição definitiva.
  // Replay idempotente (201 com o documento original, já finalizado):
  // não se manda finalize a um documento final — o provider recusa e a
  // emissão caía em ambíguo sem gravar o documento existente.
  const alreadyFinal = created.state === "final" || created.state === "settled";
  const finalized = alreadyFinal
    ? created
    : await ixFetch(account, apiKey, `/${docPath}/${docId}/change-state.json`, {
        body: { invoice: { state: "finalized" } },
        method: "PUT",
      }).catch((err) => {
        if (isAppError(err) && err.code === "INVOICING_PROVIDER_FAILED") {
          throw new AppError("INVOICING_PROVIDER_FAILED", {
            ambiguous: true,
            providerStatus: err.details?.providerStatus,
          });
        }
        throw err;
      });

  // FS (sem NIF) nasce «por pagar» no InvoiceXpress mesmo depois de paga
  // — liquida-a explicitamente por change-state (a FR, fatura-recibo, já
  // nasce liquidada pela natureza do documento). Best-effort: a FS
  // finalizada é válida; se a liquidação falhar, o operador é avisado e
  // pode liquidá-la manualmente no backoffice do provider.
  let settled = true;
  if (docPath === "simplified_invoices") {
    try {
      await ixFetch(account, apiKey, `/${docPath}/${docId}/change-state.json`, {
        body: { invoice: { state: "settled" } },
        method: "PUT",
      });
    } catch (err) {
      settled = false;
      log.warn({ docId, err }, "FS finalizada mas a liquidação falhou");
    }
  }

  return {
    docId: String(docId),
    docType: hasTaxId ? "FR" : "FS",
    emailRefused: synced.emailRefused || createEmailRefused,
    number: finalized.inverted_sequence_number ?? null,
    permalink: finalized.permalink ?? created.permalink ?? null,
    settled,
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
// verificar o InvoiceXpress antes de retry — nunca emitir um 2º doc.
const AMBIGUOUS_CLAIM_HOLD_MS = 10 * 60_000;

function isAmbiguousProviderFailure(err: unknown): boolean {
  return (
    err instanceof AppError &&
    err.code === "INVOICING_PROVIDER_FAILED" &&
    err.details?.ambiguous === true
  );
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
 * Após falha ambígua (timeout/5xx) ou 409 de uid duplicado: procura o
 * documento já criado no provider e, se existir, adota-o — gravando as
 * refs na reparação/venda em vez de emitir um segundo documento fiscal.
 */
async function recoverOrThrow(opts: {
  account: string;
  apiKey: string;
  docPath: string;
  err: unknown;
  log: FastifyBaseLogger;
  reference: string;
  uid: string;
}): Promise<IxDocument | null> {
  const ambiguous = isAmbiguousProviderFailure(opts.err);
  // A API v2 documenta 422 enquanto o primeiro pedido está a ser gravado
  // e 409 para uid já consumido — ambos significam «o documento pode já
  // existir», por isso a recuperação procura antes de qualquer retry.
  // 409 é sempre uid consumido. 422 só conta como conflito quando o erro
  // fala do uid — a v2 também usa 422 para validação (ex.: campo em
  // falta), e aí NÃO há documento nenhum para adotar: recuperar seria
  // associar uma fatura estranha ou esconder o erro verdadeiro.
  const conflict =
    isAppError(opts.err) &&
    opts.err.code === "INVOICING_PROVIDER_FAILED" &&
    (opts.err.details?.providerStatus === 409 ||
      (opts.err.details?.providerStatus === 422 &&
        String(opts.err.details?.upstream ?? "")
          .toLowerCase()
          .includes("uid")));
  if (!(ambiguous || conflict)) {
    return null;
  }
  const found = await findIssuedDocument(
    opts.account,
    opts.apiKey,
    opts.docPath,
    opts.uid,
    opts.reference
  );
  if (!found?.id) {
    return null;
  }
  opts.log.info(
    { docId: found.id, uid: opts.uid },
    "invoice recovered from provider after ambiguous failure — adopting instead of re-issuing"
  );
  return found;
}

/**
 * Resolução ativa da janela de ambiguidade (decisão do mentor): uma marca
 * `invoiceIssuingAt` sem `invoiceDocId` é uma emissão encalhada por crash
 * e NÃO expira por tempo. Na próxima tentativa de mutação financeira ou
 * faturação, confirma-se no provider pelo `proprietary_uid`:
 * - documento existe → adota-o (a reparação fica faturada);
 * - não existe → a emissão morreu antes do create: limpa a marca;
 * - provider incontactável → "unknown" e o bloqueio mantém-se.
 */
/** Procura o documento nos dois tipos em modo estrito — devolve o tipo em
 * que foi achado para as chamadas seguintes usarem o caminho certo. */
async function searchBothDocPaths(
  account: string,
  apiKey: string,
  uid: string,
  reference: string
): Promise<{ docPath: string; found: IxDocument | null }> {
  const docPaths = ["invoice_receipts", "simplified_invoices"];
  for (const path of docPaths) {
    const found = await findIssuedDocument(
      account,
      apiKey,
      path,
      uid,
      reference,
      true
    );
    if (found?.id) {
      return { docPath: path, found };
    }
  }
  return { docPath: docPaths[0], found: null };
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
    include: { customer: true },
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
  let account: string;
  let apiKey: string;
  try {
    ({ account, apiKey } = await loadInvoicingConfig(prisma as PrismaClient));
  } catch {
    // Sem configuração não há como confirmar — manter o bloqueio.
    return "unknown";
  }
  // Procurar nos DOIS tipos — o NIF pode ter sido acrescentado depois de
  // uma emissão interrompida de FS, e procurar só FR escondia-a.
  let located: { docPath: string; found: IxDocument | null } | null = null;
  try {
    located = await searchBothDocPaths(
      account,
      apiKey,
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
  const { docPath, found } = located;
  // Rascunho (crash entre o create e o finalize): quem não tem permissão
  // de faturação NUNCA o finaliza nem apaga — o bloqueio mantém-se até um
  // utilizador autorizado o resolver no ecrã Faturar.
  if (found?.id && found.state === "draft") {
    throw new AppError("INVOICE_DRAFT_PENDING");
  }
  if (!found?.id) {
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
  // O documento existe — adotá-lo com o mesmo mecanismo da recuperação.
  // O erro sintético de conflito só serve para o recoverOrThrow interno
  // prosseguir; o documento já foi confirmado acima.
  const adopted = await adoptFoundDocument({
    account,
    apiKey,
    createEmailRefused: false,
    docPath,
    err: new AppError("INVOICING_PROVIDER_FAILED", {
      ambiguous: true,
    }),
    input: {
      proprietaryUid: `job:${job.id}`,
      reference: full.jobCode,
      trackDocumentDiscount: true,
    },
    log: log ?? (console as unknown as FastifyBaseLogger),
    syncedEmailRefused: false,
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
          invoicedAt: new Date(),
        },
        where: { id: job.id },
      }),
  });
  return "invoiced";
}

function docPathFor(docType: "FS" | "FR"): string {
  return docType === "FR" ? "invoice_receipts" : "simplified_invoices";
}

/**
 * Envia o documento por email via InvoiceXpress (`email-document`).
 * https://invoicexpress.com/api-v2/invoices/send-by-email/
 */
export async function sendDocumentEmail(
  prisma: PrismaClient,
  input: { docType: "FS" | "FR"; docId: string; email: string; name: string }
): Promise<void> {
  const { account, apiKey } = await loadInvoicingConfig(prisma);
  await ixFetch(
    account,
    apiKey,
    `/${docPathFor(input.docType)}/${input.docId}/email-document.json`,
    {
      body: {
        message: {
          body: "Segue em anexo o documento da sua compra. Obrigado pela preferência.",
          client: { email: input.email, save: "0" },
          subject: "O seu documento",
        },
      },
      method: "PUT",
    }
  );
}

/**
 * Pede o PDF ao InvoiceXpress na hora — assíncrono (202 enquanto gera,
 * repetir até 200). O `pdfUrl` é um link público temporário: usa-se para
 * descarregar os bytes e NUNCA é gravado nem devolvido ao cliente.
 * https://invoicexpress.com/api-v2/invoices/generate-pdf/
 */
export async function fetchDocumentPdf(
  prisma: PrismaClient,
  docId: string
): Promise<Buffer> {
  const { account, apiKey } = await loadInvoicingConfig(prisma);
  const path = `/api/pdf/${docId}.json`;
  assertNotDemoMode();
  const deadline = Date.now() + 30_000;
  for (;;) {
    const res = await fetch(
      `https://${account}.app.invoicexpress.com${path}?api_key=${encodeURIComponent(apiKey)}`,
      { signal: AbortSignal.timeout(15_000) }
    );
    if (res.status === 200) {
      const body = (await res.json().catch(() => null)) as {
        output?: { pdfUrl?: string };
      } | null;
      const pdfUrl = body?.output?.pdfUrl;
      if (!pdfUrl) {
        throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
      }
      const pdf = await fetch(pdfUrl, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!pdf.ok) {
        throw new AppError("INVOICING_PROVIDER_FAILED", {
          providerStatus: pdf.status,
        });
      }
      return Buffer.from(await pdf.arrayBuffer());
    }
    if (res.status !== 202) {
      throw providerFailure(
        res.status,
        (await res.json().catch(() => null)) as Record<string, unknown> | null
      );
    }
    if (Date.now() > deadline) {
      throw new AppError("INVOICING_PROVIDER_FAILED", { ambiguous: true });
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

/** Opções do momento de fecho (ecrã «Faturar»). */
export interface IssueInvoiceOptions {
  /** Desconto global sobre o total — percentagem (0-100) ou valor absoluto
   * em euros, aplicado no documento via `global_discount` da API v2. */
  discount?: { valueType: "percentage" | "absolute"; value: number };
  /** Utilizador que emite — para a auditoria da resolução de rascunhos. */
  userId?: string;
}

/** O método de pagamento vai nas observações — a API v2 não tem campo
 * próprio na fatura (só existe `payment_mechanism` em recibos/pagamentos
 * parciais, que não se aplicam ao documento liquidado emitido aqui). */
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
  if (issuingKeys.has(claimKey)) {
    throw new AppError("ALREADY_INVOICED");
  }
  issuingKeys.add(claimKey);
  let ambiguousFailure = false;
  try {
    const sale = await prisma.sale.findUnique({
      include: {
        customer: true,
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
      proprietaryUid: claimKey,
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
          data: { invoiceDocId: issued.docId },
          where: { id: sale.id },
        }),
      writeFull: () =>
        prisma.sale.update({
          data: {
            invoiceDocId: issued.docId,
            invoiceDocType: issued.docType,
            invoiceNumber: issued.number,
            invoicePermalink: issued.permalink,
            invoiceTaxRate: issued.taxRate,
            invoicedAt: new Date(),
          },
          where: { id: sale.id },
        }),
    });
    return issued;
  } catch (err) {
    ambiguousFailure = isAmbiguousProviderFailure(err);
    if (ambiguousFailure) {
      log.error(
        { claimKey, err },
        "invoice issue outcome unknown — check InvoiceXpress before retrying; retries blocked for 10min"
      );
      setTimeout(
        () => issuingKeys.delete(claimKey),
        AMBIGUOUS_CLAIM_HOLD_MS
      ).unref();
      // Código próprio → a UI distingue "verificar provider" de "falhou".
      throw new AppError("INVOICING_OUTCOME_UNKNOWN");
    }
    throw err;
  } finally {
    if (!ambiguousFailure) {
      issuingKeys.delete(claimKey);
    }
  }
}

function taxRateName(config: { taxName?: string | null }): string {
  return config.taxName ?? "IVA23";
}

/** Pré-voo do caminho autorizado: rascunho pendente de emissão
 * interrompida. Só conta como igual se tiver as MESMAS linhas (nome,
 * quantidade, preço unitário sem IVA como foi enviado, taxa), o mesmo
 * total líquido e o MESMO desconto — igual segue e a recuperação
 * finaliza-o e adota-o; diferente é apagado no provider (change-state
 * `deleted`, o caminho documentado) e emite-se documento novo. Se o
 * apagamento falhar, NADA é emitido — nunca podem ficar dois documentos.
 * A auditoria da conclusão é escrita pelo chamador DEPOIS da adoção;
 * a do apagamento fica aqui, após o apagamento confirmado. */
/** Comparação linha a linha na base líquida — o provider guarda preços sem
 * IVA com 4 casas, por isso as linhas da reparação convertem-se antes de
 * comparar; o total admite 1 cêntimo de arredondamento. */
function compareDraftLines(input: {
  draftEntity:
    | {
        items?: Array<{
          name?: unknown;
          quantity?: unknown;
          tax?: { name?: unknown } | null;
          unit_price?: unknown;
        }>;
      }
    | undefined;
  lines: InvoiceLine[];
  shopTaxName: string;
  zeroRatedTaxName?: string | null;
}): {
  draftNetTotal: number;
  jobNetTotal: number;
  sameLines: boolean;
  sameTotal: boolean;
} {
  const { draftEntity, lines, shopTaxName, zeroRatedTaxName } = input;
  const rate = taxRate(shopTaxName);
  // Linhas em regime da margem saem a 0 % com o imposto IVA0 — a assinatura
  // tem de usar a mesma taxa e o mesmo código de artigo da emissão, senão
  // qualquer rascunho correto era descartado como «linhas mudaram».
  const lineRate = (li: InvoiceLine) => (li.marginScheme ? 0 : rate);
  const lineTax = (li: InvoiceLine) =>
    li.marginScheme ? (zeroRatedTaxName ?? ZERO_RATED_TAX_NAME) : shopTaxName;
  const netUnit = (grossCents: number, rateFraction: number) =>
    (
      Math.round((grossCents / 100 / (1 + rateFraction)) * 10_000) / 10_000
    ).toFixed(4);
  const signature = (
    name: string,
    qty: number,
    unitPrice: string,
    tax: string
  ) => `${name}|${qty}|${unitPrice}|${tax}`;
  const draftItems = draftEntity?.items ?? [];
  const draftSignatures = draftItems
    .map((di) =>
      signature(
        String(di.name ?? ""),
        Number(di.quantity ?? 0),
        Number(di.unit_price ?? 0).toFixed(4),
        String((di.tax as { name?: unknown } | null | undefined)?.name ?? "")
      )
    )
    .sort();
  const jobSignatures = lines
    .map((li) =>
      signature(
        li.itemCode?.trim() || "ART-GENERICO",
        li.quantity,
        netUnit(li.unitPriceGrossCents, lineRate(li)),
        lineTax(li)
      )
    )
    .sort();
  const draftNetTotal = draftItems.reduce(
    (sum, item) =>
      sum + Number(item.unit_price ?? 0) * Number(item.quantity ?? 0),
    0
  );
  const jobNetTotal = lines.reduce(
    (sum, li) =>
      sum + Number(netUnit(li.unitPriceGrossCents, lineRate(li))) * li.quantity,
    0
  );
  return {
    draftNetTotal,
    jobNetTotal,
    sameLines:
      draftSignatures.length === jobSignatures.length &&
      draftSignatures.every((sig, idx) => sig === jobSignatures[idx]),
    sameTotal: Math.abs(draftNetTotal - jobNetTotal) <= 0.011,
  };
}

/** Desconto do rascunho tem de coincidir com o pedido — ambos nulos/zero
 * contam como iguais; caso contrário tipo e valor comparam-se à décima de
 * milésima. */
function draftDiscountMatches(
  gd: { value?: unknown; value_type?: unknown } | null | undefined,
  discount: { value: number; valueType: "percentage" | "absolute" } | null
): boolean {
  const draftDiscount =
    gd &&
    (gd.value_type === "percentage" || gd.value_type === "absolute") &&
    typeof gd.value === "number"
      ? { value: gd.value, valueType: gd.value_type }
      : null;
  if (draftDiscount === null) {
    return !(discount && discount.value > 0);
  }
  return (
    discount != null &&
    draftDiscount.valueType === discount.valueType &&
    Math.abs(draftDiscount.value - discount.value) <= 0.0001
  );
}

async function discardStaleDraftIfLinesChanged(
  log: FastifyBaseLogger,
  input: {
    claimKey: string;
    discount?: { value: number; valueType: "percentage" | "absolute" } | null;
    jobCode: string;
    jobId: string;
    lines: InvoiceLine[];
    prisma: PrismaClient;
    userId?: string;
  }
): Promise<{ matchedDraftId: string | null }> {
  const { claimKey, discount, jobCode, jobId, lines, prisma, userId } = input;
  try {
    const preflightConfig = await loadInvoicingConfig(prisma);
    for (const path of ["invoice_receipts", "simplified_invoices"]) {
      const pending = await findIssuedDocument(
        preflightConfig.account,
        preflightConfig.apiKey,
        path,
        claimKey,
        jobCode
      );
      if (!(pending?.id && pending.state === "draft")) {
        continue;
      }
      const draftDoc = (await ixFetch(
        preflightConfig.account,
        preflightConfig.apiKey,
        `/${path}/${pending.id}.json`
      )) as Record<string, unknown>;
      const draftEntity = draftDoc as
        | {
            global_discount?: { value?: unknown; value_type?: unknown } | null;
            items?: Array<{
              name?: unknown;
              quantity?: unknown;
              tax?: { name?: unknown } | null;
              unit_price?: unknown;
            }>;
          }
        | undefined;
      // As linhas da margem foram escritas no rascunho com o imposto de
      // 0 % da conta («Isento», «IVA0» ou outro) — a comparação usa o mesmo
      // nome resolvido, senão todo o rascunho correto era descartado.
      // Se a consulta falhar, o AppError aborta o preflight ANTES da
      // comparação e de qualquer remoção — caso contrário um rascunho
      // válido escrito com o «Isento» da conta divergia do fallback
      // «IVA0» e era apagado sem razão. Sem imposto de 0 % a emissão
      // falha sempre mais à frente, por isso falha já aqui com o mesmo erro.
      let zeroRatedTaxName: string | null = null;
      if (lines.some((line) => line.marginScheme)) {
        zeroRatedTaxName = pickZeroRatedTaxName(
          await fetchAccountTaxes(
            preflightConfig.account,
            preflightConfig.apiKey
          )
        );
        if (!zeroRatedTaxName) {
          throw new AppError("INVOICING_REGION_TAX_MISSING", {
            context: "zero",
            taxName: "0 % (Isento)",
          });
        }
      }
      const { draftNetTotal, jobNetTotal, sameLines, sameTotal } =
        compareDraftLines({
          draftEntity,
          lines,
          shopTaxName: taxRateName(preflightConfig),
          zeroRatedTaxName,
        });

      const sameDiscount = draftDiscountMatches(
        draftEntity?.global_discount,
        discount ?? null
      );

      if (sameLines && sameTotal && sameDiscount) {
        log.info(
          { docId: pending.id },
          "pending invoice draft matches the job — finalizing and adopting"
        );
        return { matchedDraftId: String(pending.id) };
      }
      // Linhas, total ou desconto diferentes — o rascunho TEM de ser
      // apagado antes de emitir, pelo caminho documentado (change-state
      // `deleted`; um documento final nunca se apaga, mas o rascunho sim).
      // Se falhar, nada é emitido: dois documentos nunca coexistem.
      await ixFetch(
        preflightConfig.account,
        preflightConfig.apiKey,
        `/${path}/${pending.id}/change-state.json`,
        {
          body: { invoice: { state: "deleted" } },
          method: "PUT",
        }
      );
      log.warn(
        { docId: pending.id, draftNetTotal, jobNetTotal },
        "stale invoice draft discarded — lines changed since the interrupted issuance"
      );
      if (userId) {
        await createAuditLog(prisma, {
          action: AuditAction.INVOICE_DRAFT_RESOLVED,
          jobId,
          metadata: {
            draftId: String(pending.id),
            resolution: "discarded",
          },
          userId,
        }).catch(() => {
          // auditoria best-effort
        });
      }
      return { matchedDraftId: null };
    }
  } catch (preflightErr) {
    if (preflightErr instanceof AppError) {
      throw preflightErr;
    }
    log.warn(
      { err: preflightErr },
      "draft preflight failed — proceeding; recovery still prevents duplicates"
    );
  }
  return { matchedDraftId: null };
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
): Promise<{ id: string; jobCode: string }> {
  const job = await prisma.job.findUnique({
    select: { id: true, invoiceDocId: true, jobCode: true, status: true },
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
  if (issuingKeys.has(claimKey)) {
    throw new AppError("ALREADY_INVOICED");
  }
  issuingKeys.add(claimKey);
  let ambiguousFailure = false;
  // Só se limpa a marca de emissão quando foi ESTA emissão que a reclamou —
  // uma tentativa concorrente recusada (count 0) não pode limpar a marca
  // da emissão que a detém, senão as linhas ficavam editáveis a meio.
  let lockAcquired = false;
  try {
    const job = await claimJobForIssuance(prisma, jobId);
    lockAcquired = true;

    const [lockedJob, repairs, parts] = await Promise.all([
      prisma.job.findUnique({
        select: {
          customer: true,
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
    const lines: InvoiceLine[] = [
      ...repairs.map((r) => ({
        itemCode: r.itemCode ?? "SRV-REPARACAO",
        name: r.repairName,
        quantity: 1,
        unitPriceGrossCents: Math.round(Number(r.price) * 100),
      })),
      ...parts.map((p) => ({
        itemCode: p.itemCode,
        marginScheme: p.taxExemptionReason === "M13" || Boolean(p.tradeInId),
        name: p.partName,
        quantity: p.quantity,
        unitPriceGrossCents: Math.round(Number(p.unitPrice) * 100),
      })),
    ];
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
      prisma,
      userId: options.userId,
    });

    const issued = await issueDocument(prisma, log, {
      customer: lockedJob?.customer ?? null,
      lines,
      proprietaryUid: claimKey,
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
    ambiguousFailure = isAmbiguousProviderFailure(err);
    if (ambiguousFailure) {
      log.error(
        { claimKey, err },
        "invoice issue outcome unknown — check InvoiceXpress before retrying; retries blocked for 10min"
      );
      setTimeout(
        () => issuingKeys.delete(claimKey),
        AMBIGUOUS_CLAIM_HOLD_MS
      ).unref();
      // Código próprio → a UI distingue "verificar provider" de "falhou".
      throw new AppError("INVOICING_OUTCOME_UNKNOWN");
    }
    throw err;
  } finally {
    if (!ambiguousFailure) {
      issuingKeys.delete(claimKey);
    }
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
