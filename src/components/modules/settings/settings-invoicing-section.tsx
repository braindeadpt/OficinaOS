import {
  type InvoicingConfigStaleField,
  parseInvoicingConfigStaleFields,
} from "@shared/invoicing-config-stale";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import SettingsInvoicingPendingSettlements from "@/components/modules/settings/settings-invoicing-pending-settlements";
import SettingsInvoicingVendusPanel, {
  type VendusOptions,
} from "@/components/modules/settings/settings-invoicing-vendus-panel";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import api, {
  type ApiError,
  getErrorMessage,
  isResponselessRequestError,
} from "@/lib/api";
import { useDemoMode } from "@/lib/demo";
import { invoicingConfigStaleMessage } from "@/lib/invoicing-config-stale";

type InvoicingProviderId = "invoicexpress" | "moloni" | "vendus";

interface InvoicingStatus {
  account: string | null;
  capabilities: { sendEmail: boolean } | null;
  enabled: boolean;
  fiscalRegion: "ACORES" | "CONTINENTE" | "MADEIRA";
  module: boolean;
  normalRatePercent: number;
  provider: InvoicingProviderId;
  status:
    | "connected"
    | "needs_company"
    | "needs_reauth"
    | "revoked"
    | "disconnected"
    | "unknown";
  taxExternalId: string | null;
  taxName: string;
  tradeInAutoPurgeYears: number | null;
}

interface InvoicingTax {
  externalId: string;
  name: string;
  value: number | string;
}

interface MoloniNamedOption {
  id: string;
  name: string;
}

interface MoloniOptions {
  documentSets: MoloniNamedOption[];
  paymentMethods: MoloniNamedOption[];
}

interface MoloniConfigCheck {
  ok: boolean;
  stale: InvoicingConfigStaleField[];
}

const RATE_BY_REGION = { ACORES: 16, CONTINENTE: 23, MADEIRA: 22 } as const;
const MOLONI_POLL_INTERVAL_MS = 3000;
const MOLONI_POLL_TIMEOUT_MS = 120_000;

function taxesAtRate(taxes: InvoicingTax[], ratePercent: number) {
  return taxes.filter((tax) => {
    const value = Number(tax.value);
    return Number.isFinite(value) && Math.abs(value - ratePercent) < 0.001;
  });
}

function chooseRegionalTax(input: {
  allowSingleFallback?: boolean;
  provider: InvoicingProviderId;
  regionalTaxes: InvoicingTax[];
  taxExternalId: string;
  taxName: string;
}) {
  const {
    allowSingleFallback = true,
    provider,
    regionalTaxes,
    taxExternalId,
    taxName,
  } = input;
  const current = regionalTaxes.find((tax) => tax.externalId === taxExternalId);
  if (current) {
    return current;
  }
  const legacyMatches =
    provider === "invoicexpress" && taxName
      ? regionalTaxes.filter((tax) => tax.name === taxName)
      : [];
  if (legacyMatches.length === 1) {
    return legacyMatches[0];
  }
  return allowSingleFallback && regionalTaxes.length === 1
    ? regionalTaxes[0]
    : null;
}

function connectedAccountFor(status: InvoicingStatus | null) {
  if (status?.status !== "connected") {
    return "";
  }
  return status.account ?? "";
}

function taxesForAccount(
  taxes: InvoicingTax[] | null,
  taxesAccount: string | null,
  connectedAccount: string
) {
  if (!(taxes && taxesAccount === connectedAccount)) {
    return null;
  }
  return taxes;
}

function replacingCredentials(
  provider: InvoicingProviderId,
  account: string,
  apiKey: string,
  connectedAccount: string
) {
  if (provider !== "invoicexpress") {
    return false;
  }
  return Boolean(apiKey.trim() || account.trim() !== connectedAccount);
}

function saveDisabled(input: {
  busy: boolean;
  isDemo: boolean;
  replacingCredentials: boolean;
  taxSelectionMissing: boolean;
  taxesLoading: boolean;
}) {
  if (input.busy || input.isDemo || input.taxesLoading) {
    return true;
  }
  return input.taxSelectionMissing && !input.replacingCredentials;
}

function taxFormBlockState(input: {
  isDemo: boolean;
  regionalCount: number;
  status: InvoicingStatus["status"] | undefined;
  hasAccount: boolean;
  taxExternalId: string;
  taxes: InvoicingTax[] | null;
  taxesLoadFailed: boolean;
}) {
  const connected = input.status === "connected" && input.hasAccount;
  return {
    missing: connected && input.regionalCount > 0 && input.taxExternalId === "",
    loading:
      connected &&
      !input.isDemo &&
      input.taxes === null &&
      !input.taxesLoadFailed,
  };
}

function taxSelectionError(input: {
  ratePercent: number;
  regionalCount: number;
  t: (key: string, opts?: Record<string, unknown>) => string;
  taxes: InvoicingTax[] | null;
  taxesLoadFailed: boolean;
}) {
  if (input.taxesLoadFailed) {
    return input.t("invoicing.taxes_load_failed");
  }
  if (input.taxes && input.regionalCount === 0) {
    return input.t("invoicing.tax_none_for_rate", { rate: input.ratePercent });
  }
  return;
}

function statusKey(status: InvoicingStatus["status"]): string {
  if (status === "connected") {
    return "invoicing.status_connected";
  }
  if (status === "needs_company") {
    return "invoicing.status_needs_company";
  }
  if (status === "needs_reauth" || status === "revoked") {
    return "invoicing.status_needs_reauth";
  }
  if (status === "unknown") {
    return "invoicing.status_unknown";
  }
  return "invoicing.status_disconnected";
}

function serviceDisplayName(provider: InvoicingProviderId | undefined) {
  if (provider === "moloni") {
    return "Moloni";
  }
  if (provider === "vendus") {
    return "Vendus";
  }
  return "InvoiceXpress";
}

function apiKeyErrorFrom(err: unknown): string | null {
  const details = (err as ApiError | null)?.details;
  if (!(details && typeof details === "object" && !Array.isArray(details))) {
    return null;
  }
  const errors = (details as Record<string, unknown>).errors;
  if (!(errors && typeof errors === "object" && !Array.isArray(errors))) {
    return null;
  }
  const messages = (errors as Record<string, unknown>).apiKey;
  return Array.isArray(messages) && typeof messages[0] === "string"
    ? messages[0]
    : null;
}

function errorCode(err: unknown): string | null {
  const code = (err as ApiError | null)?.code;
  return typeof code === "string" ? code : null;
}

function pendingReferences(err: unknown): string[] {
  const details = (err as ApiError | null)?.details;
  if (!(details && typeof details === "object" && !Array.isArray(details))) {
    return [];
  }
  const references = (details as Record<string, unknown>).references;
  return Array.isArray(references)
    ? references.filter(
        (reference): reference is string => typeof reference === "string"
      )
    : [];
}

function focusControlSoon(id: string) {
  // O seletor começa desativado enquanto a lista (empresas/impostos) carrega
  // do serviço; um elemento disabled não aceita focus(). Tenta durante ~3s,
  // o tempo normal do carregamento, e desiste sem roubar o foco depois disso.
  let attempts = 30;
  const tryFocus = () => {
    const control = document.getElementById(id) as HTMLSelectElement | null;
    if (control && !control.disabled) {
      control.scrollIntoView?.({ block: "center" });
      control.focus();
      return;
    }
    attempts -= 1;
    if (attempts > 0) {
      window.setTimeout(tryFocus, 100);
    }
  };
  window.setTimeout(tryFocus, 100);
}

function useMoloniConfigCheck(input: {
  active: boolean;
  isDemo: boolean;
  taxExternalId: string | null | undefined;
}) {
  const { active, isDemo, taxExternalId } = input;
  const [staleFields, setStaleFields] = useState<InvoicingConfigStaleField[]>(
    []
  );
  const [correctionOpen, setCorrectionOpen] = useState(false);
  // Geração partilhada por verificações manuais e automáticas: só o
  // resultado do pedido mais recente se aplica — uma resposta atrasada de
  // um taxId anterior nunca repõe um aviso obsoleto nem limpa um novo.
  const generationRef = useRef(0);

  const checkConfig = useCallback(
    async (taxId: string | null | undefined) => {
      const generation = ++generationRef.current;
      const isLatest = () => generation === generationRef.current;
      if (!(active && !isDemo)) {
        if (isLatest()) {
          setStaleFields([]);
          setCorrectionOpen(false);
        }
        return;
      }
      try {
        const res = await api.get<MoloniConfigCheck>(
          "/settings/invoicing/moloni/config-check",
          { params: taxId ? { taxId } : {} }
        );
        const parsed = parseInvoicingConfigStaleFields(res.data.stale);
        const nextStale =
          typeof res.data.ok === "boolean" && parsed ? parsed : [];
        if (!isLatest()) {
          return;
        }
        setStaleFields(nextStale);
        if (nextStale.length === 0) {
          setCorrectionOpen(false);
        }
      } catch {
        if (isLatest()) {
          setStaleFields([]);
          setCorrectionOpen(false);
        }
      }
    },
    [active, isDemo]
  );

  // O config-check é a única fonte do aviso: 404, rede, 5xx ou uma Cloud
  // antiga/indisponível limpam o resultado e a secção fica no estado normal.
  useEffect(() => {
    checkConfig(taxExternalId).catch(() => undefined);
  }, [checkConfig, taxExternalId]);

  return {
    checkConfig,
    correctionOpen,
    setCorrectionOpen,
    staleFields,
  };
}

interface MoloniPanelProps {
  authorizeUrl: string | null;
  busy: boolean;
  companies: MoloniNamedOption[] | null;
  company: string | null;
  companyId: string;
  connected: boolean;
  documentSetId: string;
  documentSets: MoloniNamedOption[] | null;
  error: string | null;
  isDemo: boolean;
  moloniBusy: boolean;
  needsCompany: boolean;
  onAuthorized: () => void;
  onCompanyChange: (value: string) => void;
  onCompanySave: () => void;
  onDocumentSetChange: (value: string) => void;
  onPaymentMethodChange: (value: string) => void;
  onStart: () => void;
  paymentMethodId: string;
  paymentMethods: MoloniNamedOption[] | null;
  reconnect: boolean;
  staleCorrection: boolean;
  staleFields: InvoicingConfigStaleField[];
  waiting: boolean;
}

function MoloniPanel({
  authorizeUrl,
  busy,
  company,
  companyId,
  companies,
  connected,
  documentSetId,
  documentSets,
  error,
  isDemo,
  moloniBusy,
  needsCompany,
  onAuthorized,
  onCompanyChange,
  onCompanySave,
  onDocumentSetChange,
  onPaymentMethodChange,
  onStart,
  paymentMethodId,
  paymentMethods,
  reconnect,
  staleCorrection,
  staleFields,
  waiting,
}: MoloniPanelProps) {
  const { t } = useTranslation();
  const companyOptions = companies ?? [];
  const documentSetOptions = documentSets ?? [];
  const paymentMethodOptions = paymentMethods ?? [];
  const saveDisabled =
    busy ||
    isDemo ||
    moloniBusy ||
    !(documentSetId && paymentMethodId && companyId);
  const staleFieldError = (field: InvoicingConfigStaleField) =>
    staleCorrection && staleFields.includes(field)
      ? t("invoicing.config_stale_field")
      : undefined;

  return (
    <div className="flex flex-col gap-3 rounded-xl bg-surface-container px-3 py-3">
      <p className="text-on-surface-variant text-xs">
        {t("invoicing.moloni_consent")}
      </p>
      {connected && company && (
        <p className="text-on-surface text-sm">
          {t("invoicing.moloni_company_current", { company })}
        </p>
      )}

      {needsCompany ? (
        <div className="flex flex-col gap-3">
          <Field label={t("invoicing.moloni_company")}>
            <Select
              disabled={isDemo || !companies}
              id="moloni-company-select"
              onChange={(e) => onCompanyChange(e.target.value)}
              value={companyId}
            >
              <option value="">{t("invoicing.moloni_choose_company")}</option>
              {companyOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            error={staleFieldError("documentSet")}
            label={t("invoicing.moloni_document_set")}
          >
            <Select
              disabled={isDemo || !documentSets}
              id="moloni-document-set-select"
              onChange={(e) => onDocumentSetChange(e.target.value)}
              value={documentSetId}
            >
              <option value="">
                {t("invoicing.moloni_choose_document_set")}
              </option>
              {documentSetOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            error={staleFieldError("paymentMethod")}
            label={t("invoicing.moloni_payment_method")}
          >
            <Select
              disabled={isDemo || !paymentMethods}
              id="moloni-payment-method-select"
              onChange={(e) => onPaymentMethodChange(e.target.value)}
              value={paymentMethodId}
            >
              <option value="">
                {t("invoicing.moloni_choose_payment_method")}
              </option>
              {paymentMethodOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </Select>
          </Field>
          <div className="flex justify-end">
            <Button
              disabled={saveDisabled}
              loading={moloniBusy}
              onClick={onCompanySave}
            >
              {t("invoicing.moloni_company_save")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {!connected && (
            <Button
              disabled={busy || isDemo || moloniBusy}
              icon="link"
              loading={moloniBusy}
              onClick={onStart}
            >
              {reconnect
                ? t("invoicing.moloni_reconnect")
                : t("invoicing.moloni_connect")}
            </Button>
          )}
          {waiting && authorizeUrl && (
            <a
              className="inline-flex min-h-[44px] items-center rounded-lg px-3 font-bold text-primary text-xs underline"
              href={authorizeUrl}
              rel="noopener noreferrer"
              target="_blank"
            >
              {t("invoicing.moloni_open_authorization")}
            </a>
          )}
          {waiting && (
            <Button
              disabled={isDemo}
              onClick={onAuthorized}
              variant="secondary"
            >
              {t("invoicing.moloni_authorized")}
            </Button>
          )}
        </div>
      )}

      {error && (
        <p className="rounded-lg bg-error-container px-3 py-2 text-on-error-container text-xs">
          {error}
        </p>
      )}
    </div>
  );
}

function useVendusLookup({
  apiKey,
  moloniErrorMessage,
  onDirtyChange,
  setVendusBusy,
  setVendusError,
  setVendusOptions,
  setVendusPaymentMethodId,
  setVendusRegisterId,
  t,
  vendusLookupGeneration,
}: {
  apiKey: string;
  moloniErrorMessage: (err: unknown, fallback: string) => string;
  onDirtyChange?: (dirty: boolean) => void;
  setVendusBusy: (busy: boolean) => void;
  setVendusError: (error: string | null) => void;
  setVendusOptions: (options: VendusOptions | null) => void;
  setVendusPaymentMethodId: (value: string) => void;
  setVendusRegisterId: (value: string) => void;
  t: (key: string) => string;
  vendusLookupGeneration: { current: number };
}) {
  return useCallback(async () => {
    // Resultados de uma procura iniciada com outra chave/fornecedor nunca se
    // aplicam: a geração é incrementada quando a chave ou o fornecedor mudam.
    const generation = vendusLookupGeneration.current;
    setVendusBusy(true);
    setVendusError(null);
    try {
      const res = await api.post<VendusOptions>(
        "/settings/invoicing/vendus/options",
        { apiKey: apiKey.trim() }
      );
      if (generation !== vendusLookupGeneration.current) {
        return;
      }
      setVendusOptions(res.data);
      setVendusRegisterId(
        singleOptionId(res.data.registers.filter((row) => row.type === "api"))
      );
      setVendusPaymentMethodId(
        singleOptionId(
          res.data.paymentMethods.filter((row) => row.status !== "off")
        )
      );
      onDirtyChange?.(true);
    } catch (err) {
      if (generation !== vendusLookupGeneration.current) {
        return;
      }
      setVendusOptions(null);
      setVendusError(
        moloniErrorMessage(err, t("invoicing.vendus_lookup_failed"))
      );
    } finally {
      // Uma procura substituída nunca limpa o busy da procura corrente.
      if (generation === vendusLookupGeneration.current) {
        setVendusBusy(false);
      }
    }
  }, [
    apiKey,
    moloniErrorMessage,
    onDirtyChange,
    setVendusBusy,
    setVendusError,
    setVendusOptions,
    setVendusPaymentMethodId,
    setVendusRegisterId,
    t,
    vendusLookupGeneration,
  ]);
}

function singleOptionId(rows: { id: string }[]) {
  return rows.length === 1 ? rows[0].id : "";
}

function InvoicingStatusLine({
  status,
  t,
}: {
  status: InvoicingStatus | null;
  t: (key: string) => string;
}) {
  if (!status) {
    return null;
  }
  return (
    <div className="flex items-center justify-between gap-3">
      <p className="font-medium text-on-surface text-sm">
        {t("invoicing.status")}
      </p>
      <span className="text-on-surface-variant text-sm">
        {t(statusKey(status.status))}
      </span>
    </div>
  );
}

type SettingsTranslate = (
  key: string,
  opts?: Record<string, unknown>
) => string;

type InvoicingStatusLike = InvoicingStatus | null | undefined;

function invoicingProviderConnected(
  status: InvoicingStatusLike,
  provider: InvoicingProviderId
) {
  return status?.provider === provider && status.status === "connected";
}

function invoicingProviderNeedsReauth(
  status: InvoicingStatusLike,
  provider: InvoicingProviderId
) {
  return status?.provider === provider && status.status === "needs_reauth";
}

function moloniNeedsCompanySelection(
  provider: InvoicingProviderId,
  status: InvoicingStatusLike
) {
  return (
    provider === "moloni" &&
    status?.provider === "moloni" &&
    status.status === "needs_company"
  );
}

function moloniCompanySetupVisible(input: {
  correctionOpen: boolean;
  needsCompany: boolean;
  provider: InvoicingProviderId;
  staleDocumentConfig: boolean;
}) {
  return (
    input.needsCompany ||
    (input.provider === "moloni" &&
      input.correctionOpen &&
      input.staleDocumentConfig)
  );
}

function moloniConfigWarningVisible(
  connectionActive: boolean,
  provider: InvoicingProviderId
) {
  return connectionActive && provider === "moloni";
}

function invoicingTaxFieldError(input: {
  correctionOpen: boolean;
  staleFields: InvoicingConfigStaleField[];
  t: SettingsTranslate;
  taxError: string | null | undefined;
}) {
  return input.correctionOpen && input.staleFields.includes("tax")
    ? input.t("invoicing.config_stale_field")
    : input.taxError;
}

function invoicingTaxSelectDisabled(
  isDemo: boolean,
  accountTaxes: InvoicingTax[] | null,
  regionalTaxes: InvoicingTax[]
) {
  return isDemo || !accountTaxes || regionalTaxes.length === 0;
}

function providerPanelVisible(
  pendingSwitchProvider: InvoicingProviderId | null,
  provider: InvoicingProviderId,
  target: InvoicingProviderId
) {
  return !pendingSwitchProvider && provider === target;
}

function MoloniConfigStaleWarning({
  fields,
  onReview,
  t,
  visible,
}: {
  fields: InvoicingConfigStaleField[];
  onReview: () => void;
  t: SettingsTranslate;
  visible: boolean;
}) {
  if (!(visible && fields.length > 0)) {
    return null;
  }
  return (
    <div className="rounded-xl border border-warning/40 bg-warning/10 px-3 py-3">
      <p className="text-on-surface text-sm">
        {invoicingConfigStaleMessage(fields, t)}
      </p>
      <div className="mt-2">
        <Button onClick={onReview} size="sm" variant="secondary">
          {t("invoicing.config_stale_review")}
        </Button>
      </div>
    </div>
  );
}

function ProviderSwitchWarning({
  currentServiceName,
  onCancel,
  onConfirm,
  pendingProvider,
  t,
}: {
  currentServiceName: string;
  onCancel: () => void;
  onConfirm: () => void;
  pendingProvider: InvoicingProviderId | null;
  t: SettingsTranslate;
}) {
  if (!pendingProvider) {
    return null;
  }
  return (
    <div className="rounded-xl border border-warning/40 bg-warning/10 px-3 py-3">
      <p className="text-on-surface text-sm">
        {t("invoicing.switch_warning", {
          currentService: currentServiceName,
        })}
      </p>
      <div className="mt-2 flex gap-2">
        <Button onClick={onConfirm} size="sm" variant="secondary">
          {t("invoicing.switch_confirm")}
        </Button>
        <Button onClick={onCancel} size="sm" variant="ghost">
          {t("cancel")}
        </Button>
      </div>
    </div>
  );
}

function InvoiceXpressFields({
  account,
  apiKey,
  apiKeyError,
  isDemo,
  onAccountChange,
  onApiKeyChange,
  status,
  t,
  visible,
}: {
  account: string;
  apiKey: string;
  apiKeyError: string | null;
  isDemo: boolean;
  onAccountChange: (value: string) => void;
  onApiKeyChange: (value: string) => void;
  status: InvoicingStatus | null;
  t: SettingsTranslate;
  visible: boolean;
}) {
  if (!visible) {
    return null;
  }
  return (
    <>
      <Field label={t("invoicing.account")}>
        <Input
          autoComplete="off"
          disabled={isDemo}
          onChange={(e) => onAccountChange(e.target.value)}
          placeholder={t("invoicing.account_placeholder")}
          value={account}
        />
      </Field>

      <Field
        error={apiKeyError}
        hint={t("invoicing.credentials_consent")}
        label={t("invoicing.api_key")}
      >
        <Input
          autoComplete="off"
          disabled={isDemo}
          onChange={(e) => onApiKeyChange(e.target.value)}
          placeholder={
            status?.status === "connected"
              ? t("invoicing.api_key_set")
              : t("invoicing.api_key_placeholder")
          }
          type="password"
          value={apiKey}
        />
      </Field>
    </>
  );
}

export default function SettingsInvoicingSection({
  onDirtyChange,
  onToast,
}: {
  onDirtyChange?: (dirty: boolean) => void;
  onToast: (msg: string, type: "success" | "error") => void;
}) {
  const { t } = useTranslation();
  const isDemo = useDemoMode();
  const [status, setStatus] = useState<InvoicingStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] =
    useState<InvoicingProviderId>("invoicexpress");
  const [account, setAccount] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [apiKeyError, setApiKeyError] = useState<string | null>(null);
  const [taxExternalId, setTaxExternalId] = useState("");
  const [taxName, setTaxName] = useState("");
  const [taxes, setTaxes] = useState<InvoicingTax[] | null>(null);
  const [taxesAccount, setTaxesAccount] = useState<string | null>(null);
  const [taxesLoadFailed, setTaxesLoadFailed] = useState(false);
  const [fiscalRegion, setFiscalRegion] = useState<
    "ACORES" | "CONTINENTE" | "MADEIRA"
  >("CONTINENTE");
  const [autoPurgeYears, setAutoPurgeYears] = useState("");
  const [pendingSwitchProvider, setPendingSwitchProvider] =
    useState<InvoicingProviderId | null>(null);
  const [moloniBusy, setMoloniBusy] = useState(false);
  const [moloniError, setMoloniError] = useState<string | null>(null);
  const [moloniWaiting, setMoloniWaiting] = useState(false);
  const [moloniAuthorizeUrl, setMoloniAuthorizeUrl] = useState<string | null>(
    null
  );
  const [moloniCompanies, setMoloniCompanies] = useState<
    MoloniNamedOption[] | null
  >(null);
  const [moloniCompanyId, setMoloniCompanyId] = useState("");
  const [moloniOptions, setMoloniOptions] = useState<MoloniOptions | null>(
    null
  );
  const [moloniDocumentSetId, setMoloniDocumentSetId] = useState("");
  const [moloniPaymentMethodId, setMoloniPaymentMethodId] = useState("");
  const [vendusBusy, setVendusBusy] = useState(false);
  const [vendusError, setVendusError] = useState<string | null>(null);
  const [vendusOptions, setVendusOptions] = useState<VendusOptions | null>(
    null
  );
  const [vendusRegisterId, setVendusRegisterId] = useState("");
  const [vendusPaymentMethodId, setVendusPaymentMethodId] = useState("");
  const [vendusMode, setVendusMode] = useState<"" | "normal" | "tests">("");

  const moloniErrorMessage = useCallback(
    (err: unknown, fallback: string) => {
      const references = pendingReferences(err);
      if (errorCode(err) === "INVOICING_PENDING_ISSUANCE") {
        return t("errors.invoicing_pending_issuance_refs", {
          references: references.join(", "),
        });
      }
      return getErrorMessage(err, fallback);
    },
    [t]
  );
  const refreshSequence = useRef(0);
  const appliedRefreshSequence = useRef(0);
  const vendusLookupGeneration = useRef(0);
  const [vendusDirty, setVendusDirty] = useState(false);

  const refresh = useCallback(
    async (syncForm = true): Promise<InvoicingStatus | null> => {
      const sequence = ++refreshSequence.current;
      try {
        const res = await api.get<InvoicingStatus>("/settings/invoicing");
        if (sequence < appliedRefreshSequence.current) {
          return null;
        }
        appliedRefreshSequence.current = sequence;
        setStatus(res.data);
        if (syncForm) {
          setEnabled(res.data.enabled);
          setProvider(res.data.provider ?? "invoicexpress");
          setAccount(res.data.account ?? "");
          setTaxExternalId(res.data.taxExternalId ?? "");
          setTaxName(res.data.taxName || "");
          setFiscalRegion(res.data.fiscalRegion || "CONTINENTE");
          setAutoPurgeYears(
            res.data.tradeInAutoPurgeYears
              ? String(res.data.tradeInAutoPurgeYears)
              : ""
          );
          setApiKey("");
          setApiKeyError(null);
        }
        return res.data;
      } catch {
        if (sequence >= appliedRefreshSequence.current) {
          appliedRefreshSequence.current = sequence;
        }
        return null;
      }
    },
    []
  );

  useEffect(() => {
    refresh().catch(() => null);
  }, [refresh]);

  const connectedAccount = connectedAccountFor(status);
  const moloniConnectionActive = invoicingProviderConnected(status, "moloni");
  const {
    checkConfig: checkMoloniConfig,
    correctionOpen: moloniCorrectionOpen,
    setCorrectionOpen: setMoloniCorrectionOpen,
    staleFields: moloniConfigStale,
  } = useMoloniConfigCheck({
    active: moloniConnectionActive,
    isDemo,
    taxExternalId: status?.taxExternalId,
  });

  // Quando a conta ligada muda fora de uma gravação reconhecida (ex.: uma
  // gravação ambígua em que a Cloud aplicou a conta nova), a seleção de
  // imposto — que é por conta — deixou de pertencer ao formulário: limpa-a
  // para nunca ser apresentada como válida na conta nova e sincroniza o
  // campo da conta. Na carga inicial mantém-se a seleção restaurada.
  const lastConnectedAccountRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (lastConnectedAccountRef.current === undefined) {
      lastConnectedAccountRef.current = connectedAccount;
      return;
    }
    if (lastConnectedAccountRef.current === connectedAccount) {
      return;
    }
    const previous = lastConnectedAccountRef.current;
    lastConnectedAccountRef.current = connectedAccount;
    // Sem conta anterior não há seleção em risco de ser alheia: a transição
    // null→conta é a carga inicial (ou a primeira ligação), onde a seleção
    // restaurada se mantém. Só uma conta diferente e conhecida reconcilia.
    if (!(previous && connectedAccount)) {
      return;
    }
    // Preserva uma edição feita entretanto: só sincroniza o campo se ele
    // ainda mostrar a conta anterior (ou estiver vazio) — texto escrito pelo
    // utilizador depois da transição não é sobrescrito pela reconciliação.
    setAccount((current) =>
      current === previous || current.trim() === "" ? connectedAccount : current
    );
    setTaxExternalId("");
    setTaxName("");
  }, [connectedAccount]);

  useEffect(() => {
    if (!connectedAccount || isDemo) {
      setTaxes(null);
      setTaxesAccount(null);
      setTaxesLoadFailed(false);
      return;
    }
    let cancelled = false;
    setTaxes(null);
    setTaxesLoadFailed(false);
    api
      .get<{ taxes: InvoicingTax[] }>("/settings/invoicing/taxes")
      .then((res) => {
        if (!cancelled) {
          setTaxes(res.data.taxes);
          setTaxesAccount(connectedAccount);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTaxes([]);
          setTaxesAccount(connectedAccount);
          setTaxesLoadFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [connectedAccount, isDemo]);

  useEffect(() => {
    if (!taxes || taxesLoadFailed || taxesAccount !== connectedAccount) {
      return;
    }
    const regionalTaxes = taxesAtRate(taxes, RATE_BY_REGION[fiscalRegion]);
    const selected = chooseRegionalTax({
      // Uma taxa Moloni já gravada nunca é substituída por omissão: se
      // desapareceu do serviço, o config-check é quem explica a correção.
      allowSingleFallback: !(
        provider === "moloni" &&
        (status?.taxExternalId ||
          (moloniCorrectionOpen && moloniConfigStale.includes("tax")))
      ),
      provider,
      regionalTaxes,
      taxExternalId,
      taxName,
    });
    if (selected?.externalId === taxExternalId) {
      if (selected && taxName !== selected.name) {
        setTaxName(selected.name);
      }
      return;
    }
    const nextExternalId = selected?.externalId ?? "";
    const nextName = selected?.name ?? "";
    if (nextExternalId !== taxExternalId || nextName !== taxName) {
      setTaxExternalId(nextExternalId);
      setTaxName(nextName);
      onDirtyChange?.(true);
    }
  }, [
    connectedAccount,
    fiscalRegion,
    onDirtyChange,
    provider,
    taxExternalId,
    taxName,
    taxes,
    moloniConfigStale,
    moloniCorrectionOpen,
    status?.taxExternalId,
    taxesAccount,
    taxesLoadFailed,
  ]);

  useEffect(() => {
    if (!moloniWaiting) {
      return;
    }
    let cancelled = false;
    const deadline = Date.now() + MOLONI_POLL_TIMEOUT_MS;
    const poll = async () => {
      const next = await refresh(false);
      if (cancelled) {
        return;
      }
      const finished =
        next?.provider === "moloni" &&
        (next.status === "connected" || next.status === "needs_company");
      if (finished || Date.now() >= deadline) {
        setMoloniWaiting(false);
      }
    };
    poll().catch(() => null);
    const interval = window.setInterval(() => {
      poll().catch(() => null);
    }, MOLONI_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [moloniWaiting, refresh]);

  const moloniNeedsCompany = moloniNeedsCompanySelection(provider, status);
  const moloniStaleDocumentConfig = moloniConfigStale.some(
    (field) => field === "documentSet" || field === "paymentMethod"
  );
  const moloniCompanySetupOpen = moloniCompanySetupVisible({
    correctionOpen: moloniCorrectionOpen,
    needsCompany: moloniNeedsCompany,
    provider,
    staleDocumentConfig: moloniStaleDocumentConfig,
  });
  const wasMoloniNeedsCompany = useRef(false);

  useEffect(() => {
    const enteredCompanySetup =
      moloniCompanySetupOpen && !wasMoloniNeedsCompany.current;
    wasMoloniNeedsCompany.current = moloniCompanySetupOpen;
    if (enteredCompanySetup) {
      setMoloniCompanies(null);
      setMoloniOptions(null);
      setMoloniCompanyId("");
      setMoloniDocumentSetId("");
      setMoloniPaymentMethodId("");
    }
  }, [moloniCompanySetupOpen]);

  useEffect(() => {
    if (!moloniCompanySetupOpen) {
      setMoloniCompanies(null);
      return;
    }
    let cancelled = false;
    api
      .get<{ companies: MoloniNamedOption[] }>(
        "/settings/invoicing/moloni/companies"
      )
      .then((res) => {
        if (cancelled) {
          return;
        }
        setMoloniCompanies(res.data.companies);
        if (!moloniCorrectionOpen && res.data.companies.length === 1) {
          setMoloniCompanyId(res.data.companies[0].id);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setMoloniError(
            moloniErrorMessage(err, t("invoicing.moloni_companies_failed"))
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [moloniCompanySetupOpen, moloniCorrectionOpen, moloniErrorMessage, t]);

  useEffect(() => {
    if (!(moloniCompanySetupOpen && moloniCompanyId)) {
      setMoloniOptions(null);
      return;
    }
    let cancelled = false;
    api
      .get<MoloniOptions>("/settings/invoicing/moloni/options", {
        params: { companyId: moloniCompanyId },
      })
      .then((res) => {
        if (cancelled) {
          return;
        }
        setMoloniOptions(res.data);
        if (!moloniCorrectionOpen && res.data.documentSets.length === 1) {
          setMoloniDocumentSetId(res.data.documentSets[0].id);
        }
        if (!moloniCorrectionOpen && res.data.paymentMethods.length === 1) {
          setMoloniPaymentMethodId(res.data.paymentMethods[0].id);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setMoloniError(
            moloniErrorMessage(err, t("invoicing.moloni_options_failed"))
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    moloniCompanyId,
    moloniCompanySetupOpen,
    moloniCorrectionOpen,
    moloniErrorMessage,
    t,
  ]);

  function handleProviderChange(next: InvoicingProviderId) {
    const connectedLike =
      status &&
      status.provider !== next &&
      (status.status === "connected" ||
        status.status === "needs_company" ||
        status.status === "needs_reauth");
    setProvider(next);
    setApiKey("");
    setApiKeyError(null);
    setVendusError(null);
    setVendusOptions(null);
    setVendusRegisterId("");
    setVendusPaymentMethodId("");
    setVendusMode("");
    setVendusDirty(false);
    vendusLookupGeneration.current += 1;
    setVendusBusy(false);
    setPendingSwitchProvider(connectedLike ? next : null);
  }

  // Alterações à configuração Vendus sem a chave não chegam à Cloud: sem
  // este bloqueio o toast de sucesso reportava uma gravação que omitiu
  // exatamente os campos que o utilizador editou. E o modo nunca é assumido:
  // uma ligação em testes não pode virar produção por omissão silenciosa ao
  // substituir apenas a chave.
  function vendusSaveBlockReason(): string | null {
    if (provider !== "vendus") {
      return null;
    }
    if (vendusDirty && !apiKey.trim()) {
      return "invoicing.vendus_key_required";
    }
    if (apiKey.trim() && !vendusMode) {
      return "invoicing.vendus_mode_required";
    }
    return null;
  }

  function vendusCredentialPayload() {
    if (!(provider === "vendus" && apiKey.trim())) {
      return {};
    }
    return {
      apiKey: apiKey.trim(),
      vendusMode,
      vendusPaymentMethodId,
      vendusRegisterId,
    };
  }

  async function handleSave() {
    const vendusBlock = vendusSaveBlockReason();
    if (vendusBlock) {
      if (vendusBlock === "invoicing.vendus_key_required") {
        setApiKeyError(t(vendusBlock));
      }
      onToast(t(vendusBlock), "error");
      return;
    }
    setBusy(true);
    setApiKeyError(null);
    try {
      await api.put("/settings/invoicing", {
        enabled,
        fiscalRegion,
        taxExternalId,
        taxName,
        tradeInAutoPurgeYears:
          autoPurgeYears.trim() === "" ? null : Number(autoPurgeYears),
        provider,
        ...(provider === "invoicexpress" &&
        (apiKey.trim() || account.trim() !== (status?.account ?? ""))
          ? { account: account.trim(), apiKey: apiKey.trim() }
          : {}),
        ...vendusCredentialPayload(),
      });
      await refresh();
      checkMoloniConfig(taxExternalId).catch(() => undefined);
      setVendusDirty(false);
      onDirtyChange?.(false);
      onToast(t("invoicing.saved"), "success");
    } catch (err) {
      // Uma gravação falhada pode ter aplicado a transição na Cloud —
      // reconcilia o estado apresentado sem perder as edições do formulário.
      refresh(false).catch(() => null);
      const fieldError = apiKeyErrorFrom(err);
      setApiKeyError(fieldError ? t(fieldError) : null);
      onToast(moloniErrorMessage(err, t("invoicing.save_failed")), "error");
    } finally {
      setBusy(false);
    }
  }

  const handleVendusLookup = useVendusLookup({
    apiKey,
    moloniErrorMessage,
    onDirtyChange,
    setVendusBusy,
    setVendusError,
    setVendusOptions,
    vendusLookupGeneration,
    setVendusPaymentMethodId,
    setVendusRegisterId,
    t,
  });

  async function handleDisconnect() {
    setBusy(true);
    try {
      await api.delete("/settings/invoicing/connection");
      setMoloniWaiting(false);
      await refresh();
      onDirtyChange?.(false);
      onToast(t("invoicing.disconnected"), "success");
    } catch (err) {
      onToast(getErrorMessage(err, t("invoicing.disconnect_failed")), "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleMoloniStart() {
    setMoloniBusy(true);
    setMoloniError(null);
    try {
      const res = await api.post<{ authorizeUrl: string }>(
        "/settings/invoicing/moloni/start"
      );
      window.open(res.data.authorizeUrl, "_blank", "noopener,noreferrer");
      setMoloniAuthorizeUrl(res.data.authorizeUrl);
      setMoloniWaiting(true);
    } catch (err) {
      setMoloniError(
        moloniErrorMessage(err, t("invoicing.moloni_connect_failed"))
      );
    } finally {
      setMoloniBusy(false);
    }
  }

  async function handleMoloniAuthorized() {
    const next = await refresh(false);
    if (
      next?.provider === "moloni" &&
      (next.status === "connected" || next.status === "needs_company")
    ) {
      setMoloniWaiting(false);
      setMoloniAuthorizeUrl(null);
    }
  }

  function handleMoloniConfigCorrection() {
    if (moloniConfigStale.length === 0) {
      return;
    }
    // Cliques repetidos não voltam a limpar: com a correção já aberta o
    // efeito de carregamento não corre de novo e o operador ficava sem
    // empresas selecionáveis — e destruía escolhas já feitas a meio.
    if (!moloniCorrectionOpen) {
      setMoloniCorrectionOpen(true);
      if (moloniStaleDocumentConfig) {
        setMoloniCompanies(null);
        setMoloniOptions(null);
        setMoloniCompanyId("");
        setMoloniDocumentSetId("");
        setMoloniPaymentMethodId("");
      }
      if (moloniConfigStale.includes("tax")) {
        if (taxExternalId) {
          onDirtyChange?.(true);
        }
        setTaxExternalId("");
        setTaxName("");
      }
    }
    if (moloniStaleDocumentConfig) {
      focusControlSoon("moloni-company-select");
    } else if (moloniConfigStale.includes("tax")) {
      focusControlSoon("invoicing-tax-select");
    }
  }

  async function handleMoloniCompanySave() {
    if (!(moloniCompanyId && moloniDocumentSetId && moloniPaymentMethodId)) {
      return;
    }
    setMoloniBusy(true);
    setMoloniError(null);
    try {
      await api.post("/settings/invoicing/moloni/company", {
        companyId: moloniCompanyId,
        documentSetId: moloniDocumentSetId,
        paymentMethodId: moloniPaymentMethodId,
      });
      // A gravação da empresa limpa a taxa gravada no servidor — a
      // verificação tem de usar o estado refrescado, não o deste render.
      const next = await refresh();
      checkMoloniConfig(next?.taxExternalId).catch(() => undefined);
      onToast(t("invoicing.moloni_company_saved"), "success");
    } catch (err) {
      await refresh(false);
      setMoloniError(
        isResponselessRequestError(err)
          ? t("invoicing.moloni_company_unconfirmed")
          : moloniErrorMessage(err, t("invoicing.moloni_company_failed"))
      );
    } finally {
      setMoloniBusy(false);
    }
  }

  if (!(status?.module || isDemo)) {
    return null;
  }

  const currentServiceName = serviceDisplayName(status?.provider);
  const moloniReconnect = invoicingProviderNeedsReauth(status, "moloni");
  const accountTaxes = taxesForAccount(taxes, taxesAccount, connectedAccount);
  const regionalRatePercent = RATE_BY_REGION[fiscalRegion];
  const regionalTaxes = taxesAtRate(accountTaxes ?? [], regionalRatePercent);
  const taxError = taxSelectionError({
    ratePercent: regionalRatePercent,
    regionalCount: regionalTaxes.length,
    t,
    taxes: accountTaxes,
    taxesLoadFailed,
  });
  const taxBlockState = taxFormBlockState({
    hasAccount: Boolean(connectedAccount),
    isDemo,
    regionalCount: regionalTaxes.length,
    status: status?.status,
    taxExternalId,
    taxes: accountTaxes,
    taxesLoadFailed,
  });
  const taxesLoading = taxBlockState.loading;
  const taxSelectionMissing = taxBlockState.missing;
  const replacingInvoicingCredentials = replacingCredentials(
    provider,
    account,
    apiKey,
    status?.account ?? ""
  );

  return (
    <div className="flex flex-col gap-4 rounded-2xl bg-surface-container-low p-4">
      <div>
        <div className="font-semibold text-on-surface text-sm">
          {t("invoicing.title")}
        </div>
        <p className="text-on-surface-variant text-xs">
          {t("invoicing.subtitle")}
        </p>
      </div>

      {isDemo && (
        <p className="rounded-lg bg-surface-container px-3 py-2 text-on-surface-variant text-xs">
          {t("invoicing.demo_unavailable")}
        </p>
      )}

      <InvoicingStatusLine status={status} t={t} />

      <SettingsInvoicingPendingSettlements />

      <MoloniConfigStaleWarning
        fields={moloniConfigStale}
        onReview={handleMoloniConfigCorrection}
        t={t}
        visible={moloniConfigWarningVisible(moloniConnectionActive, provider)}
      />

      <Field label={t("invoicing.provider")}>
        <Select
          disabled={isDemo}
          onChange={(e) =>
            handleProviderChange(e.target.value as InvoicingProviderId)
          }
          value={provider}
        >
          <option value="invoicexpress">InvoiceXpress</option>
          <option value="moloni">Moloni</option>
          <option value="vendus">Vendus</option>
        </Select>
      </Field>

      <ProviderSwitchWarning
        currentServiceName={currentServiceName}
        onCancel={() => {
          setProvider(status?.provider ?? "invoicexpress");
          setPendingSwitchProvider(null);
        }}
        onConfirm={() => setPendingSwitchProvider(null)}
        pendingProvider={pendingSwitchProvider}
        t={t}
      />

      {providerPanelVisible(pendingSwitchProvider, provider, "moloni") && (
        <MoloniPanel
          authorizeUrl={moloniAuthorizeUrl}
          busy={busy}
          companies={moloniCompanies}
          company={status?.account ?? null}
          companyId={moloniCompanyId}
          connected={moloniConnectionActive}
          documentSetId={moloniDocumentSetId}
          documentSets={moloniOptions?.documentSets ?? null}
          error={moloniError}
          isDemo={isDemo}
          moloniBusy={moloniBusy}
          needsCompany={moloniCompanySetupOpen}
          onAuthorized={handleMoloniAuthorized}
          onCompanyChange={(value) => {
            setMoloniCompanyId(value);
            setMoloniOptions(null);
            setMoloniDocumentSetId("");
            setMoloniPaymentMethodId("");
          }}
          onCompanySave={handleMoloniCompanySave}
          onDocumentSetChange={setMoloniDocumentSetId}
          onPaymentMethodChange={setMoloniPaymentMethodId}
          onStart={handleMoloniStart}
          paymentMethodId={moloniPaymentMethodId}
          paymentMethods={moloniOptions?.paymentMethods ?? null}
          reconnect={moloniReconnect}
          staleCorrection={moloniCorrectionOpen}
          staleFields={moloniConfigStale}
          waiting={moloniWaiting}
        />
      )}

      {providerPanelVisible(pendingSwitchProvider, provider, "vendus") && (
        <SettingsInvoicingVendusPanel
          apiKey={apiKey}
          apiKeyError={apiKeyError}
          busy={vendusBusy}
          connected={invoicingProviderConnected(status, "vendus")}
          error={vendusError}
          isDemo={isDemo}
          mode={vendusMode}
          onApiKeyChange={(value) => {
            setApiKey(value);
            setApiKeyError(null);
            setVendusOptions(null);
            setVendusRegisterId("");
            setVendusPaymentMethodId("");
            vendusLookupGeneration.current += 1;
            setVendusBusy(false);
            onDirtyChange?.(true);
          }}
          onDirty={() => onDirtyChange?.(true)}
          onLookup={handleVendusLookup}
          onModeChange={(value) => {
            setVendusMode(value);
            setVendusDirty(true);
          }}
          onPaymentMethodChange={(value) => {
            setVendusPaymentMethodId(value);
            setVendusDirty(true);
          }}
          onRegisterChange={(value) => {
            setVendusRegisterId(value);
            setVendusDirty(true);
          }}
          options={vendusOptions}
          paymentMethodId={vendusPaymentMethodId}
          registerId={vendusRegisterId}
          saving={busy}
        />
      )}

      <InvoiceXpressFields
        account={account}
        apiKey={apiKey}
        apiKeyError={apiKeyError}
        isDemo={isDemo}
        onAccountChange={(value) => {
          setAccount(value);
          onDirtyChange?.(true);
        }}
        onApiKeyChange={(value) => {
          setApiKey(value);
          setApiKeyError(null);
          onDirtyChange?.(true);
        }}
        status={status}
        t={t}
        visible={providerPanelVisible(
          pendingSwitchProvider,
          provider,
          "invoicexpress"
        )}
      />

      <Field label={t("invoicing.fiscal_region")}>
        <Select
          disabled={isDemo}
          onChange={(e) => {
            const region = e.target.value as typeof fiscalRegion;
            setFiscalRegion(region);
            setTaxExternalId("");
            setTaxName("");
            onDirtyChange?.(true);
          }}
          value={fiscalRegion}
        >
          <option value="CONTINENTE">
            {t("invoicing.fiscal_region_continente")}
          </option>
          <option value="MADEIRA">
            {t("invoicing.fiscal_region_madeira")}
          </option>
          <option value="ACORES">{t("invoicing.fiscal_region_acores")}</option>
        </Select>
      </Field>

      <Field
        error={invoicingTaxFieldError({
          correctionOpen: moloniCorrectionOpen,
          staleFields: moloniConfigStale,
          t,
          taxError,
        })}
        label={t("invoicing.tax_name")}
      >
        <Select
          disabled={invoicingTaxSelectDisabled(
            isDemo,
            accountTaxes,
            regionalTaxes
          )}
          id="invoicing-tax-select"
          onChange={(e) => {
            const nextExternalId = e.target.value;
            const selected = regionalTaxes.find(
              (tax) => tax.externalId === nextExternalId
            );
            setTaxExternalId(nextExternalId);
            setTaxName(selected?.name ?? "");
            onDirtyChange?.(true);
          }}
          value={taxExternalId}
        >
          <option value="">{t("invoicing.tax_choose")}</option>
          {regionalTaxes.map((tax) => (
            <option key={tax.externalId} value={tax.externalId}>
              {tax.name}
            </option>
          ))}
        </Select>
      </Field>

      <Field
        hint={t("invoicing.tradein_auto_purge_hint")}
        label={t("invoicing.tradein_auto_purge")}
      >
        <Input
          disabled={isDemo}
          inputMode="numeric"
          onChange={(e) => {
            setAutoPurgeYears(e.target.value);
            onDirtyChange?.(true);
          }}
          placeholder="—"
          type="number"
          value={autoPurgeYears}
        />
      </Field>

      <div className="flex items-center justify-between">
        <p
          className="font-medium text-on-surface text-sm"
          id="invoicing-enabled-label"
        >
          {t("invoicing.enabled")}
        </p>
        <Switch
          ariaLabelledBy="invoicing-enabled-label"
          checked={enabled}
          disabled={isDemo}
          onChange={(checked) => {
            setEnabled(checked);
            onDirtyChange?.(true);
          }}
        />
      </div>

      <div className="flex justify-end gap-2">
        {status && status.status !== "disconnected" && (
          <Button
            disabled={busy || isDemo}
            icon="link_off"
            onClick={handleDisconnect}
            variant="destructive-soft"
          >
            {t("invoicing.disconnect")}
          </Button>
        )}
        <Button
          disabled={saveDisabled({
            busy,
            isDemo,
            replacingCredentials: replacingInvoicingCredentials,
            taxSelectionMissing,
            taxesLoading,
          })}
          icon="save"
          onClick={handleSave}
        >
          {t("save")}
        </Button>
      </div>
    </div>
  );
}
