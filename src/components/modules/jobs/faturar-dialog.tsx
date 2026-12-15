import { PAYMENT_METHODS } from "@shared/constants";
import type { PartsCatalog } from "@shared/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import DeliverJobDialog from "@/components/modules/jobs/deliver-job-dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { useFormatCurrency } from "@/hooks/use-format-currency";
import { useModalEffects } from "@/hooks/use-modal-effects";
import {
  isInvoicingCustomerSyncError,
  isResponselessRequestError,
} from "@/lib/api";
import {
  fetchInvoicingStatus,
  type IssuedInvoice,
  issueJobInvoice,
  openInvoicePdf,
  sendInvoiceEmail,
} from "@/lib/api-invoicing";
import { invoicingConfigStaleErrorMessage } from "@/lib/invoicing-config-stale";
import { openPdfBlankWindow, replacePdfObjectUrl } from "@/lib/open-pdf";
import { useJobsStore } from "@/stores/jobs";
import { usePartsCatalogStore } from "@/stores/parts-catalog";
import { useSettingsStore } from "@/stores/settings";

interface InvoiceLine {
  isAccessory?: boolean;
  kind: "repair" | "part";
  marginScheme?: boolean;
  name: string;
  quantity: number;
  total: number;
  unitPrice?: number;
}

type DiscountKind = "none" | "percentage" | "absolute";

interface FaturarJob {
  balanceDue: number;
  customerEmail: string | null;
  customerName: string;
  depositAmount: number;
  deviceModel: string;
  hasLoanerDevice?: boolean;
  id: string;
  invoiceIssuingAt?: string | null;
  jobCode: string;
  lines: InvoiceLine[];
  loanerNote?: string | null;
  loanerReturnedAt?: string | Date | null;
  paymentOnDeliveryMethod?: string | null;
  status: string;
}

interface FaturarDialogProps {
  job: FaturarJob;
  /** Recarrega a reparação depois de qualquer mutação (peça, pagamento, emissão). */
  onChanged: () => void;
  onClose: () => void;
  open: boolean;
}

interface PaymentRow {
  amount: number;
  id: string;
  method: string;
}

function extractInvoiceFields(err: unknown): string[] {
  // O interceptor da API rejeita com {code, message, details} já achatado —
  // procura aí primeiro e no envelope axios como fallback. O servidor só
  // envia nomes de campo de uma lista fechada — nunca texto do fornecedor.
  const direct = (err as { details?: { fields?: unknown } })?.details;
  if (Array.isArray(direct?.fields)) {
    return direct.fields as string[];
  }
  const nested = (
    err as { response?: { data?: { details?: { fields?: unknown } } } }
  )?.response?.data?.details;
  return Array.isArray(nested?.fields) ? (nested?.fields as string[]) : [];
}

function extractErrorCode(err: unknown): string | undefined {
  return (
    (err as { response?: { data?: { code?: string } } })?.response?.data
      ?.code ?? (err as { code?: string })?.code
  );
}

function classifyInvoiceIssueError(
  err: unknown,
  t: (key: string) => string,
  wasPending: boolean
) {
  const configStaleMessage = invoicingConfigStaleErrorMessage(err, t);
  const found = extractInvoiceFields(err);
  const code = extractErrorCode(err);
  const outcomeUnknown = code === "INVOICING_OUTCOME_UNKNOWN";
  // Um timeout/erro de rede do cliente pode acontecer depois de o servidor
  // ter recebido a emissão: sem resposta não há prova de falha.
  const responselessAmbiguous = isResponselessRequestError(err);
  // Uma recusa pré-escrita validada é definitiva — mesmo depois de uma
  // tentativa anterior pendente, já não há ambiguidade sobre o resultado.
  const pending =
    !configStaleMessage &&
    (outcomeUnknown || responselessAmbiguous || wasPending);
  let message = t("faturar.issue_failed");
  if (pending) {
    message = t("errors.invoice_outcome_unknown");
  } else if (code === "INVOICING_TAX_NOT_SELECTED") {
    message = t("errors.invoicing_tax_not_selected");
  } else if (configStaleMessage) {
    message = configStaleMessage;
  } else if (isInvoicingCustomerSyncError(err)) {
    message = t("errors.invoice_customer_sync_failed");
  }
  return {
    code,
    fields: configStaleMessage ? [] : found,
    message,
    pending,
  };
}

function IssueErrorNotice({
  error,
  errorCode,
  fields,
  t,
}: {
  error: string;
  errorCode: string | null;
  fields: string[];
  t: (key: string) => string;
}) {
  return (
    <div className="mb-3 rounded-lg bg-error-container px-3 py-2 text-on-error-container text-sm">
      {errorCode === "INVOICING_TAX_NOT_SELECTED" ? (
        <Link className="underline underline-offset-2" to="/settings?tab=cloud">
          {error}
        </Link>
      ) : (
        <p>{error}</p>
      )}
      {errorCode === "INVOICING_CONFIG_STALE" && (
        <p className="mt-1">
          <Link
            className="font-semibold underline underline-offset-2"
            to="/settings?tab=cloud"
          >
            {t("invoicing.config_stale_open_settings")}
          </Link>
        </p>
      )}
      {fields.map((field) => (
        <p className="mt-1 text-xs" key={field}>
          {t(`invoice_field_error.${field}`)}
        </p>
      ))}
    </div>
  );
}

async function invoicePdfFallbackUrl(
  docType: "FS" | "FR",
  docId: string,
  targetWindow: Window | null,
  onFailure: () => void,
  onDraft: () => void
): Promise<string | null> {
  try {
    const result = await openInvoicePdf(docType, docId, targetWindow);
    return result.opened ? null : result.url;
  } catch (err) {
    if (targetWindow && !targetWindow.closed) {
      targetWindow.close();
    }
    if (extractErrorCode(err) === "INVOICING_DOCUMENT_DRAFT") {
      onDraft();
    } else {
      onFailure();
    }
    return null;
  }
}

interface IssuedPanelProps {
  emailBusy: boolean;
  emailError: boolean;
  emailSent: boolean;
  issued: IssuedInvoice;
  job: FaturarJob;
  onClose: () => void;
  onDownloadPdf: () => void;
  onRequestDeliver: () => void;
  onSendEmail: () => void;
  pdfBusy: boolean;
  pdfErrorMessage: string | null;
  pdfUrl: string | null;
  showDeliver: boolean;
  showDocumentActions: boolean;
  showEmail: boolean;
}

function IssuedPanel({
  emailBusy,
  emailError,
  emailSent,
  issued,
  job,
  onClose,
  onDownloadPdf,
  onRequestDeliver,
  onSendEmail,
  pdfBusy,
  pdfErrorMessage,
  pdfUrl,
  showDeliver,
  showDocumentActions,
  showEmail,
}: IssuedPanelProps) {
  const { t } = useTranslation();
  return (
    <div className="mt-6">
      <div className="rounded-xl bg-primary-container px-4 py-3">
        <p className="font-bold text-on-primary-container">
          {t("faturar.issued_title", {
            type: issued.docType,
            number: issued.number ?? "",
          })}
        </p>
        {issued.emailRefused && (
          <p className="mt-2 rounded-lg bg-error-container px-3 py-2 text-on-error-container text-xs">
            {t("faturar.email_refused_warning")}
          </p>
        )}
        {!issued.settled && (
          <p className="mt-2 text-on-primary-container text-xs">
            {t("faturar.settle_failed_warning")}
          </p>
        )}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {showDocumentActions && showEmail && job.customerEmail && (
          <button
            className="min-h-[44px] flex-1 rounded-lg border border-outline px-3 font-bold text-primary text-xs disabled:opacity-50"
            disabled={emailBusy || emailSent}
            onClick={onSendEmail}
            type="button"
          >
            {emailSent ? t("faturar.email_sent") : t("faturar.email_send")}
          </button>
        )}
        {showDocumentActions && (
          <button
            className="min-h-[44px] flex-1 rounded-lg border border-outline px-3 font-bold text-primary text-xs disabled:opacity-50"
            disabled={pdfBusy}
            onClick={onDownloadPdf}
            type="button"
          >
            {t("faturar.pdf_view")}
          </button>
        )}
      </div>
      {pdfUrl && (
        <a
          className="mt-2 inline-flex min-h-[44px] items-center rounded-lg border border-outline px-3 font-bold text-primary text-xs"
          href={pdfUrl}
          rel="noopener noreferrer"
          target="_blank"
        >
          {t("faturar.pdf_open_link")}
        </a>
      )}
      {(emailError || pdfErrorMessage) && (
        <p className="mt-2 rounded-lg bg-error-container px-3 py-2 text-on-error-container text-xs">
          {emailError ? t("faturar.email_failed") : pdfErrorMessage}
        </p>
      )}
      {job.status !== "DELIVERED" && !showDeliver && (
        <div className="mt-5 rounded-xl border border-outline-variant px-4 py-3">
          <p className="font-semibold text-on-surface text-sm">
            {t("faturar.mark_delivered_question")}
          </p>
          <div className="mt-2 flex gap-2">
            <button
              className="min-h-[44px] flex-1 rounded-lg bg-primary font-bold text-on-primary text-xs"
              onClick={() => onRequestDeliver()}
              type="button"
            >
              {t("common.yes")}
            </button>
            <button
              className="min-h-[44px] flex-1 rounded-lg border border-outline font-bold text-on-surface text-xs"
              onClick={onClose}
              type="button"
            >
              {t("common.no")}
            </button>
          </div>
        </div>
      )}
      {(job.status === "DELIVERED" || showDeliver === false) && (
        <button
          className="mt-4 min-h-[44px] w-full rounded-xl bg-primary font-bold text-on-primary"
          onClick={onClose}
          type="button"
        >
          {t("common.close")}
        </button>
      )}
    </div>
  );
}

interface AccessoriesSectionProps {
  accBusy: string | null;
  accError: string | null;
  accSearch: string;
  fmt: (v: number) => string;
  items: PartsCatalog[];
  onAdd: (item: PartsCatalog) => void;
  onSearchChange: (v: string) => void;
  showSuggestionsHint: boolean;
}

function AccessoriesSection({
  accBusy,
  accError,
  accSearch,
  fmt,
  items,
  onAdd,
  onSearchChange,
  showSuggestionsHint,
}: AccessoriesSectionProps) {
  const { t } = useTranslation();
  return (
    <section className="mt-5">
      <h3 className="font-bold font-label text-on-surface-variant text-xs uppercase tracking-wide">
        {t("faturar.accessories_title")}
      </h3>
      <Input
        className="mt-2 min-h-[44px] w-full rounded-lg border border-outline-variant bg-surface-container px-3 text-sm"
        onChange={(e) => onSearchChange(e.target.value)}
        placeholder={t("faturar.accessory_search")}
        value={accSearch}
      />
      {accError && <p className="mt-1 text-error text-xs">{accError}</p>}
      {items.length > 0 && (
        <ul className="mt-2 divide-y divide-outline-variant rounded-lg border border-outline-variant">
          {items.map((item) => (
            <li
              className="flex items-center justify-between px-3 py-2 text-sm"
              key={item.id}
            >
              <span className="flex-1 text-on-surface">
                {item.name}
                <span className="ml-2 text-on-surface-variant text-xs">
                  {fmt(Number(item.defaultPrice ?? 0))}
                </span>
              </span>
              <button
                className="inline-flex min-h-[36px] items-center gap-1 rounded-lg px-2 font-bold text-primary text-xs hover:bg-primary/10 disabled:opacity-50"
                disabled={accBusy === item.id}
                onClick={() => onAdd(item)}
                type="button"
              >
                <Icon className="text-[16px]" name="add" />
                {t("faturar.accessory_add")}
              </button>
            </li>
          ))}
        </ul>
      )}
      {showSuggestionsHint && (
        <p className="mt-1 text-on-surface-variant text-xs">
          {t("faturar.accessory_suggestions_hint")}
        </p>
      )}
    </section>
  );
}

interface PaymentSectionProps {
  balanceCents: number;
  fmt: (v: number) => string;
  onAddPayment: () => void;
  onAmountChange: (v: string) => void;
  onMethodChange: (v: string) => void;
  payAmount: string;
  payBusy: boolean;
  payError: string | null;
  payMethod: string;
  payments: { amount: number; id: string; method: string }[];
  rateBlocked: boolean;
}

function PaymentSection({
  balanceCents,
  fmt,
  onAddPayment,
  onAmountChange,
  onMethodChange,
  payAmount,
  payBusy,
  payError,
  payMethod,
  payments,
  rateBlocked,
}: PaymentSectionProps) {
  const { t } = useTranslation();
  return (
    <section className="mt-5">
      <h3 className="font-bold font-label text-on-surface-variant text-xs uppercase tracking-wide">
        {t("faturar.payment_title")}
      </h3>
      <div className="mt-2 flex items-baseline justify-between rounded-xl bg-surface-container-high px-4 py-3">
        <span className="font-bold font-label text-on-surface-variant text-xs uppercase">
          {t("payments.balance_due")}
        </span>
        <span
          className={`font-extrabold text-lg ${balanceCents > 0 ? "text-error" : "text-primary"}`}
        >
          {fmt(Math.max(0, balanceCents) / 100)}
        </span>
      </div>
      {payments.length > 0 && (
        <ul className="mt-2 divide-y divide-outline-variant text-sm">
          {payments.map((p) => (
            <li className="flex justify-between py-1.5" key={p.id}>
              <span className="text-on-surface-variant">
                {t(`payment_method.${p.method}`)}
              </span>
              <span className="font-semibold text-on-surface">
                {fmt(p.amount)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {balanceCents > 0 && (
        <div className="mt-2 flex items-center gap-2">
          <Input
            className="min-h-[44px] w-28 rounded-lg border border-outline-variant bg-surface-container px-3 text-sm"
            inputMode="decimal"
            onChange={(e) => onAmountChange(e.target.value)}
            placeholder={(Math.max(0, balanceCents) / 100)
              .toFixed(2)
              .replace(".", ",")}
            value={payAmount}
          />
          <Select
            aria-label={t("faturar.payment_method")}
            className="min-h-[44px] flex-1 rounded-lg border border-outline-variant bg-surface-container px-2 text-sm"
            onChange={(e) => onMethodChange(e.target.value)}
            value={payMethod}
          >
            {PAYMENT_METHODS.map((m) => (
              <option key={m} value={m}>
                {t(`payment_method.${m}`)}
              </option>
            ))}
          </Select>
          <button
            className="min-h-[44px] rounded-lg bg-primary px-3 font-bold text-on-primary text-xs disabled:opacity-50"
            disabled={payBusy || !payAmount || rateBlocked}
            onClick={onAddPayment}
            type="button"
          >
            {t("faturar.payment_register")}
          </button>
        </div>
      )}
      {payError && <p className="mt-1 text-error text-xs">{payError}</p>}
    </section>
  );
}

function resolveDiscountCents(input: {
  discountKind: DiscountKind;
  discountValue: string;
  linesTotal: number;
  netTotalCents: number;
}) {
  const { discountKind, discountValue, linesTotal, netTotalCents } = input;
  let requestedDiscountCents = 0;
  if (discountKind !== "none" && discountValue) {
    const v = Number.parseFloat(discountValue.replace(",", "."));
    if (!Number.isNaN(v) && v > 0) {
      const totalCents = Math.round(linesTotal * 100);
      requestedDiscountCents =
        discountKind === "percentage"
          ? Math.round((totalCents * v) / 100)
          : Math.round(v * 100);
    }
  }
  const discountCapCents =
    discountKind === "absolute" ? netTotalCents : Math.round(linesTotal * 100);
  return {
    discountCappedByNet:
      discountKind === "absolute" && requestedDiscountCents > netTotalCents,
    discountCents: Math.min(requestedDiscountCents, discountCapCents),
    requestedDiscountCents,
  };
}

function DiscountSection({
  cappedByNet,
  discountCents,
  discountKind,
  discountValue,
  fmt,
  maxCents,
  missingRate,
  onKindChange,
  onRetry,
  onValueChange,
}: {
  cappedByNet: boolean;
  discountCents: number;
  discountKind: DiscountKind;
  discountValue: string;
  fmt: (n: number) => string;
  maxCents: number;
  missingRate: boolean;
  onKindChange: (kind: DiscountKind) => void;
  onRetry: () => void;
  onValueChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <section className="mt-5">
      <h3 className="font-bold font-label text-on-surface-variant text-xs uppercase tracking-wide">
        {t("faturar.discount_title")}
      </h3>
      <div className="mt-2 flex items-center gap-2">
        <Select
          aria-label={t("faturar.discount_title")}
          className="min-h-[44px] rounded-lg border border-outline-variant bg-surface-container px-2 text-sm"
          onChange={(e) => onKindChange(e.target.value as DiscountKind)}
          value={discountKind}
        >
          <option value="none">{t("faturar.discount_none")}</option>
          <option value="percentage">{t("faturar.discount_percentage")}</option>
          <option value="absolute">{t("faturar.discount_absolute")}</option>
        </Select>
        {discountKind !== "none" && (
          <Input
            className="min-h-[44px] w-28 rounded-lg border border-outline-variant bg-surface-container px-3 text-sm"
            inputMode="decimal"
            onChange={(e) => onValueChange(e.target.value)}
            placeholder={discountKind === "percentage" ? "10" : "5,00"}
            value={discountValue}
          />
        )}
        {discountCents > 0 && (
          <span className="font-semibold text-error text-sm">
            −{fmt(discountCents / 100)}
          </span>
        )}
      </div>
      <DiscountWarnings
        cappedByNet={cappedByNet}
        fmt={fmt}
        maxCents={maxCents}
        missingRate={missingRate}
        onRetry={onRetry}
      />
    </section>
  );
}

/** Refresca as definições de faturação em cada abertura do dialog: a
 * região fiscal pode ter mudado noutra sessão/separador e a taxa em cache
 * ficaria obsoleta. Enquanto o refresh DESTA abertura não concluir com
 * sucesso, a taxa em cache não é prova de frescura — o desconto absoluto
 * e a emissão ficam bloqueados no dialog. */
function useInvoicingRateRefresh(
  open: boolean,
  fetchInvoicingSettings: () => Promise<boolean>
) {
  const [rateRefresh, setRateRefresh] = useState<"error" | "ok" | "pending">(
    "pending"
  );
  const refreshSeq = useRef(0);
  const refreshRate = useCallback(() => {
    const seq = ++refreshSeq.current;
    setRateRefresh("pending");
    fetchInvoicingSettings()
      .then((applied) => {
        if (seq === refreshSeq.current) {
          setRateRefresh(applied ? "ok" : "error");
        }
      })
      .catch(() => {
        if (seq === refreshSeq.current) {
          setRateRefresh("error");
        }
      });
  }, [fetchInvoicingSettings]);
  useEffect(() => {
    if (open) {
      refreshRate();
    }
  }, [open, refreshRate]);
  return { rateRefresh, refreshRate };
}

function DiscountWarnings({
  cappedByNet,
  fmt,
  maxCents,
  missingRate,
  onRetry,
}: {
  cappedByNet: boolean;
  fmt: (n: number) => string;
  maxCents: number;
  missingRate: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (missingRate) {
    return (
      <p className="mt-2 flex items-center gap-2 rounded-lg bg-error-container px-3 py-2 text-on-error-container text-xs">
        {t("faturar.discount_rate_unavailable")}
        <button className="font-bold underline" onClick={onRetry} type="button">
          {t("retry")}
        </button>
      </p>
    );
  }
  if (cappedByNet) {
    return (
      <p className="mt-2 rounded-lg bg-warning/10 px-3 py-2 text-on-surface text-xs">
        {t("faturar.discount_capped_net", { max: fmt(maxCents / 100) })}
      </p>
    );
  }
  return null;
}

function issueButtonLabel({
  effectiveTotal,
  fmt,
  invoicePending,
  issueBusy,
  t,
}: {
  effectiveTotal: number;
  fmt: (value: number) => string;
  invoicePending: boolean;
  issueBusy: boolean;
  t: (key: string, opts?: Record<string, unknown>) => string;
}): string {
  if (issueBusy) {
    return t("faturar.issuing");
  }
  if (invoicePending) {
    return t("invoicing.retry_pending");
  }
  return t("faturar.issue_button", { total: fmt(Math.max(0, effectiveTotal)) });
}

function missingMoloniTaxSelection(
  settings: ReturnType<typeof useSettingsStore.getState>["invoicingSettings"]
): boolean {
  return (
    settings?.enabled === true &&
    settings.module === true &&
    settings.provider === "moloni" &&
    settings.status === "connected" &&
    !(settings.taxExternalId ?? "").trim()
  );
}

function missingTaxBlocksNewIssuance(input: {
  invoiceIssuingAt?: string | null;
  invoicePending: boolean;
  missingTax: boolean;
}): boolean {
  return input.missingTax && !input.invoicePending && !input.invoiceIssuingAt;
}

/**
 * Ecrã «Faturar» — o momento de fecho da reparação num só diálogo:
 * linhas → acessórios → desconto → pagamento → emissão. O botão Emitir só
 * fica ativo com o saldo a zero porque a FR/FS certifica o total liquidado.
 */
export default function FaturarDialog({
  job,
  open,
  onClose,
  onChanged,
}: FaturarDialogProps) {
  const { t } = useTranslation();
  const fmt = useFormatCurrency();

  // ── pagamentos ──
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [payAmount, setPayAmount] = useState("");
  const [payMethod, setPayMethod] = useState<string>("CASH");
  const [payBusy, setPayBusy] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);

  // ── acessórios ──
  const [accSearch, setAccSearch] = useState("");
  const [accBusy, setAccBusy] = useState<string | null>(null);
  const [accError, setAccError] = useState<string | null>(null);
  const { parts: catalogItems, fetchParts: fetchCatalogParts } =
    usePartsCatalogStore();
  const invoicingSettings = useSettingsStore((s) => s.invoicingSettings);
  const fetchInvoicingSettings = useSettingsStore(
    (s) => s.fetchInvoicingSettings
  );

  // ── desconto ──
  const [discountKind, setDiscountKind] = useState<DiscountKind>("none");
  const [discountValue, setDiscountValue] = useState("");

  // ── emissão ──
  const [issueBusy, setIssueBusy] = useState(false);
  const [issueError, setIssueError] = useState<string | null>(null);
  const [issueErrorCode, setIssueErrorCode] = useState<string | null>(null);
  const [invoicePending, setInvoicePending] = useState(false);
  const [invoiceFields, setInvoiceFields] = useState<string[]>([]);
  const [issued, setIssued] = useState<IssuedInvoice | null>(null);
  const [emailBusy, setEmailBusy] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  // Com a confirmação de entrega aberta, o Escape pertence-lhe — sem isto
  // fechava os dois e o operador perdia as ações de email/PDF pós-emissão.
  const showDeliverRef = useRef(false);
  const closeUnlessDelivering = useCallback(() => {
    if (!showDeliverRef.current) {
      onClose();
    }
  }, [onClose]);
  useModalEffects(open, closeUnlessDelivering, dialogRef);
  const [emailSent, setEmailSent] = useState(false);
  const [emailError, setEmailError] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfErrorMessage, setPdfErrorMessage] = useState<string | null>(null);
  const [pdfFallbackUrl, setPdfFallbackUrl] = useState<string | null>(null);
  const [documentDraft, setDocumentDraft] = useState(false);
  const [emailAvailable, setEmailAvailable] = useState<boolean | null>(null);
  const [showDeliver, setShowDeliver] = useState(false);
  useEffect(() => {
    showDeliverRef.current = showDeliver;
  }, [showDeliver]);

  const linesTotal = useMemo(
    () => job.lines.reduce((sum, l) => sum + l.total, 0),
    [job.lines]
  );

  // Sem fallback silencioso para 23 %: se as definições não carregarem,
  // uma loja a 22/16 % teria o teto do desconto calculado com a taxa errada.
  // O desconto absoluto e a emissão ficam bloqueados até a taxa existir.
  const normalRatePercent = invoicingSettings?.normalRatePercent ?? null;
  const netTotalCents = useMemo(() => {
    // Mesma conversão usada no payload da API v2: preço unitário bruto →
    // líquido com 4 casas, multiplicado pela quantidade. Linhas M13 ficam
    // a 0 %, por isso o valor bruto já é o líquido.
    const euros = job.lines.reduce((sum, line) => {
      const rate = line.marginScheme ? 0 : (normalRatePercent ?? 23);
      const unitGross = line.unitPrice ?? line.total / line.quantity;
      const netUnit =
        Math.round((unitGross / (1 + rate / 100)) * 10_000) / 10_000;
      return sum + netUnit * line.quantity;
    }, 0);
    return Math.max(0, Math.floor(euros * 100 + 0.000_001));
  }, [job.lines, normalRatePercent]);

  const { discountCappedByNet, discountCents } = useMemo(
    () =>
      resolveDiscountCents({
        discountKind,
        discountValue,
        linesTotal,
        netTotalCents,
      }),
    [discountKind, discountValue, linesTotal, netTotalCents]
  );

  const effectiveTotal = linesTotal - discountCents / 100;

  const paidTotal = useMemo(
    () => payments.reduce((sum, p) => sum + p.amount, 0),
    [payments]
  );
  // Resíduos de vírgula flutuante não são saldo — compara ao cêntimo.
  const balanceCents = Math.round(
    (effectiveTotal - paidTotal - job.depositAmount) * 100
  );

  const refreshPayments = useCallback(async () => {
    try {
      const result = await useJobsStore.getState().fetchPayments(job.id);
      setPayments(
        result.payments.map((pay) => ({
          amount: Number(pay.amount),
          id: pay.id,
          method: pay.method,
        }))
      );
    } catch {
      // sem lista — o erro global da página cobre falhas de rede
    }
  }, [job.id]);

  useEffect(() => {
    if (!open) {
      return;
    }
    refreshPayments();
    fetchInvoicingStatus()
      .then((invoicingStatus) => {
        setEmailAvailable(invoicingStatus.emailAvailable === true);
      })
      .catch(() => setEmailAvailable(false));
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = "";
    };
  }, [open, refreshPayments]);

  const { rateRefresh, refreshRate } = useInvoicingRateRefresh(
    open,
    fetchInvoicingSettings
  );

  // pesquisa no servidor com debounce — o catálogo pode ter mais do que a
  // primeira página e o nome exato de um artigo tem de o encontrar.
  useEffect(() => {
    if (!open) {
      return;
    }
    const timer = setTimeout(() => {
      fetchCatalogParts({
        isActive: true,
        limit: 100,
        search: accSearch.trim() || undefined,
      }).catch(() => {
        /* catálogo vazio não impede faturar */
      });
    }, 300);
    return () => clearTimeout(timer);
  }, [open, accSearch, fetchCatalogParts]);

  // sugestões: produtos cujo nome contém o modelo do aparelho; o resto do
  // catálogo filtra pela pesquisa livre.
  const modelNeedle = job.deviceModel.trim().toLowerCase();
  const suggestions = useMemo(
    () =>
      modelNeedle
        ? catalogItems.filter(
            (p) =>
              (p.stockQuantity ?? 0) > 0 &&
              p.name.toLowerCase().includes(modelNeedle)
          )
        : [],
    [catalogItems, modelNeedle]
  );
  const searchResults = useMemo(() => {
    const needle = accSearch.trim().toLowerCase();
    if (!needle) {
      return [];
    }
    return catalogItems
      .filter(
        (p) =>
          (p.stockQuantity ?? 0) > 0 && p.name.toLowerCase().includes(needle)
      )
      .slice(0, 6);
  }, [catalogItems, accSearch]);

  const handleAddAccessory = useCallback(
    async (item: PartsCatalog) => {
      setAccBusy(item.id);
      setAccError(null);
      try {
        await useJobsStore.getState().addPart(job.id, {
          partId: item.id,
          partName: item.name,
          category: item.category ?? "OTHER",
          unitPrice: Number(item.defaultPrice ?? 0),
          quantity: 1,
          supplier: item.supplier ?? undefined,
          isAccessory: true,
        });
        setAccSearch("");
        onChanged();
      } catch {
        setAccError(t("faturar.accessory_failed"));
      } finally {
        setAccBusy(null);
      }
    },
    [job.id, onChanged, t]
  );

  const handleAddPayment = useCallback(async () => {
    const amount = Number.parseFloat(payAmount.replace(",", "."));
    if (Number.isNaN(amount) || amount <= 0) {
      return;
    }
    setPayBusy(true);
    setPayError(null);
    try {
      await useJobsStore.getState().addPayment(job.id, {
        amount,
        method: payMethod,
      });
      setPayAmount("");
      await refreshPayments();
      onChanged();
    } catch (err) {
      setPayError(err instanceof Error ? err.message : t("errors.add_payment"));
    } finally {
      setPayBusy(false);
    }
  }, [job.id, payAmount, payMethod, refreshPayments, onChanged, t]);

  const handleIssue = useCallback(async () => {
    setIssueBusy(true);
    setIssueError(null);
    setIssueErrorCode(null);
    setInvoiceFields([]);
    try {
      const rawValue = Number.parseFloat(discountValue.replace(",", "."));
      const discount =
        discountKind !== "none" && discountCents > 0
          ? {
              valueType: discountKind as "percentage" | "absolute",
              // absoluto: envia o valor truncado que a pré-visualização
              // mostrou — nunca um desconto maior do que o documento.
              value:
                discountKind === "absolute" ? discountCents / 100 : rawValue,
            }
          : undefined;
      const result = await issueJobInvoice(job.id, discount);
      setInvoicePending(false);
      setIssued(result);
      onChanged();
    } catch (err) {
      const issue = classifyInvoiceIssueError(err, t, invoicePending);
      setInvoiceFields(issue.fields);
      setIssueErrorCode(issue.code ?? null);
      setInvoicePending(issue.pending);
      setIssueError(issue.message);
    } finally {
      setIssueBusy(false);
    }
  }, [
    job.id,
    discountKind,
    discountCents,
    discountValue,
    invoicePending,
    onChanged,
    t,
  ]);

  const handleSendEmail = useCallback(async () => {
    if (!(issued && job.customerEmail)) {
      return;
    }
    setEmailBusy(true);
    setEmailError(false);
    try {
      await sendInvoiceEmail(
        issued.docType,
        issued.docId,
        job.customerEmail,
        job.customerName
      );
      setEmailSent(true);
    } catch (err) {
      const code = extractErrorCode(err);
      if (code === "EMAIL_NOT_CONFIGURED") {
        setEmailAvailable(false);
      }
      if (code === "INVOICING_DOCUMENT_DRAFT") {
        setDocumentDraft(true);
        setPdfFallbackUrl((current) => replacePdfObjectUrl(current, null));
        setPdfErrorMessage(t("errors.invoicing_document_draft"));
        setEmailError(false);
      } else {
        setEmailError(true);
      }
      setEmailSent(false);
    } finally {
      setEmailBusy(false);
    }
  }, [issued, job.customerEmail, job.customerName, t]);

  const handleDownloadPdf = useCallback(async () => {
    if (!issued) {
      return;
    }
    setPdfBusy(true);
    setPdfErrorMessage(null);
    setPdfFallbackUrl((current) => replacePdfObjectUrl(current, null));
    const targetWindow = openPdfBlankWindow();
    const nextUrl = await invoicePdfFallbackUrl(
      issued.docType,
      issued.docId,
      targetWindow,
      () => setPdfErrorMessage(t("faturar.pdf_failed")),
      () => {
        setDocumentDraft(true);
        setEmailError(false);
        setPdfErrorMessage(t("errors.invoicing_document_draft"));
      }
    );
    setPdfFallbackUrl((current) => replacePdfObjectUrl(current, nextUrl));
    setPdfBusy(false);
  }, [issued, t]);

  if (!open) {
    return null;
  }

  const absoluteDiscountWithoutRate =
    discountKind === "absolute" &&
    (normalRatePercent === null || rateRefresh !== "ok");
  const missingInvoicingTax = missingMoloniTaxSelection(invoicingSettings);
  const missingTaxBlock = missingTaxBlocksNewIssuance({
    invoiceIssuingAt: job.invoiceIssuingAt,
    invoicePending,
    missingTax: missingInvoicingTax,
  });
  const canEmit =
    balanceCents <= 0 &&
    linesTotal > 0 &&
    !issued &&
    !absoluteDiscountWithoutRate &&
    !missingTaxBlock;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        aria-labelledby="faturar-title"
        aria-modal="true"
        className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-surface-container-lowest p-6 shadow-xl"
        ref={dialogRef}
        role="dialog"
      >
        <div className="flex items-center justify-between">
          <h2
            className="font-bold font-headline text-lg text-on-surface"
            id="faturar-title"
          >
            {t("faturar.title")}
          </h2>
          <button
            aria-label={t("common.close")}
            className="min-h-[44px] min-w-[44px] text-on-surface-variant"
            onClick={onClose}
            type="button"
          >
            <Icon name="close" />
          </button>
        </div>

        {job.invoiceIssuingAt && (
          <div className="mt-4 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-on-surface text-sm">
            {t("faturar.draft_pending_warning")}
          </div>
        )}

        {/* ── 1. Linhas ── */}
        <section className="mt-4">
          <h3 className="font-bold font-label text-on-surface-variant text-xs uppercase tracking-wide">
            {t("faturar.lines_title")}
          </h3>
          <ul className="mt-2 divide-y divide-outline-variant">
            {job.lines.map((line) => (
              <li
                className="flex items-center justify-between py-2 text-sm"
                key={`${line.kind}-${line.name}`}
              >
                <span className="text-on-surface">
                  {line.name}
                  {line.quantity > 1 ? ` ×${line.quantity}` : ""}
                  {line.isAccessory && (
                    <span className="ml-2 rounded-full bg-secondary-container px-2 py-0.5 text-[10px] text-on-secondary-container">
                      {t("faturar.accessory_badge")}
                    </span>
                  )}
                </span>
                <span className="font-semibold text-on-surface">
                  {fmt(line.total)}
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-1 flex justify-between font-bold text-sm">
            <span>{t("faturar.subtotal")}</span>
            <span>{fmt(linesTotal)}</span>
          </div>
        </section>

        {!issued && (
          <AccessoriesSection
            accBusy={accBusy}
            accError={accError}
            accSearch={accSearch}
            fmt={fmt}
            items={accSearch ? searchResults : suggestions}
            onAdd={handleAddAccessory}
            onSearchChange={setAccSearch}
            showSuggestionsHint={!accSearch && suggestions.length > 0}
          />
        )}

        {/* ── 3. Desconto ── */}
        {!issued && (
          <DiscountSection
            cappedByNet={discountCappedByNet}
            discountCents={discountCents}
            discountKind={discountKind}
            discountValue={discountValue}
            fmt={fmt}
            maxCents={netTotalCents}
            missingRate={absoluteDiscountWithoutRate}
            onKindChange={setDiscountKind}
            onRetry={refreshRate}
            onValueChange={setDiscountValue}
          />
        )}

        {!issued && (
          <PaymentSection
            balanceCents={balanceCents}
            fmt={fmt}
            onAddPayment={handleAddPayment}
            onAmountChange={setPayAmount}
            onMethodChange={setPayMethod}
            payAmount={payAmount}
            payBusy={payBusy}
            payError={payError}
            payMethod={payMethod}
            payments={payments}
            rateBlocked={discountKind === "absolute" && rateRefresh !== "ok"}
          />
        )}

        {/* ── emissão ── */}
        {!issued && (
          <div className="mt-6">
            {issueError && (
              <IssueErrorNotice
                error={issueError}
                errorCode={issueErrorCode}
                fields={invoiceFields}
                t={t}
              />
            )}
            <button
              className="min-h-[48px] w-full rounded-xl bg-primary font-bold text-on-primary transition-opacity disabled:opacity-40"
              disabled={!canEmit || issueBusy}
              onClick={handleIssue}
              type="button"
            >
              {issueButtonLabel({
                effectiveTotal,
                fmt,
                invoicePending,
                issueBusy,
                t,
              })}
            </button>
            {missingInvoicingTax &&
              !invoicePending &&
              !job.invoiceIssuingAt && (
                <p className="mt-2 text-center text-on-surface-variant text-xs">
                  <Link
                    className="underline underline-offset-2"
                    to="/settings?tab=cloud"
                  >
                    {t("errors.invoicing_tax_not_selected")}
                  </Link>
                </p>
              )}
            {balanceCents > 0 && (
              <p className="mt-2 text-center text-on-surface-variant text-xs">
                {t("faturar.issue_requires_zero")}
              </p>
            )}
          </div>
        )}

        {issued && (
          <IssuedPanel
            emailBusy={emailBusy}
            emailError={emailError}
            emailSent={emailSent}
            issued={issued}
            job={job}
            onClose={onClose}
            onDownloadPdf={handleDownloadPdf}
            onRequestDeliver={() => setShowDeliver(true)}
            onSendEmail={handleSendEmail}
            pdfBusy={pdfBusy}
            pdfErrorMessage={pdfErrorMessage}
            pdfUrl={pdfFallbackUrl}
            showDeliver={showDeliver}
            showDocumentActions={!documentDraft}
            showEmail={emailAvailable === true}
          />
        )}

        {showDeliver && (
          <DeliverJobDialog
            balanceDue={0}
            job={
              {
                id: job.id,
                jobCode: job.jobCode,
                status: job.status,
                depositAmount: job.depositAmount,
                hasLoanerDevice: job.hasLoanerDevice,
                loanerNote: job.loanerNote,
                loanerReturnedAt: job.loanerReturnedAt,
                paymentOnDeliveryMethod: job.paymentOnDeliveryMethod,
              } as never
            }
            onCancel={() => setShowDeliver(false)}
            onDelivered={() => {
              setShowDeliver(false);
              onChanged();
              onClose();
            }}
            open={showDeliver}
          />
        )}
      </div>
    </div>
  );
}
