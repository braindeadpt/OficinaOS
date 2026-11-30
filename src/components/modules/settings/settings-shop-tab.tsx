import { COUNTRIES, CURRENCIES } from "@shared/constants";
import { TIMEZONE_OPTIONS } from "@shared/timezones";
import type { ShopSettings } from "@shared/types";
import type { FormEvent } from "react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import api from "@/lib/api";
import { useDemoMode } from "@/lib/demo";
import { parseRevenueGoalInput } from "@/lib/parse-revenue-goal";
import { getPhonePlaceholder } from "@/lib/phone-formats";
import { useSettingsStore } from "@/stores/settings";

interface RemoteBackupStatus {
  lastRemoteCopyAt: string | null;
  lastRestoreCheckAt: string | null;
  remoteCopyHoursAgo: number | null;
  remoteCopyStale: boolean;
  restoreCheckDaysAgo: number | null;
  restoreCheckStale: boolean;
}

interface BackupStatus {
  dumpCount: number;
  hoursAgo: number | null;
  lastBackupAt: string | null;
  remote: RemoteBackupStatus;
  remoteConfigured: boolean;
  stale: boolean;
}

function BackupStatusCard() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<BackupStatus | null>(null);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await api.get("/settings/backups/status");
      setStatus(res.data as BackupStatus);
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  return (
    <div className="rounded-xl border border-outline-variant bg-surface-container-low p-4">
      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className="material-symbols-outlined text-[20px]"
        >
          settings_backup_restore
        </span>
        <h3 className="font-bold font-headline text-on-surface text-sm">
          {t("backups_title")}
        </h3>
        <span
          className={`ml-auto h-2.5 w-2.5 rounded-full ${
            status && !status.stale && status.lastBackupAt
              ? "bg-primary"
              : "bg-error"
          }`}
        />
      </div>
      <p className="mt-2 font-body text-on-surface-variant text-sm">
        {status?.lastBackupAt
          ? t("backups_last", {
              count: status.dumpCount,
              hours: status.hoursAgo ?? 0,
            })
          : t("backups_missing")}
      </p>
      {status?.stale && status.lastBackupAt && (
        <p className="mt-1 font-label text-error text-xs">
          {t("backups_stale")}
        </p>
      )}

      {status?.remoteConfigured && <RemoteBackupRows remote={status.remote} />}
    </div>
  );
}

function RemoteBackupRows({ remote }: { remote: RemoteBackupStatus }) {
  const { t } = useTranslation();
  return (
    <div className="mt-3 space-y-1 border-outline-variant border-t pt-2">
      <p className="flex items-center gap-1.5 font-label text-on-surface-variant text-xs">
        <span
          aria-hidden="true"
          className={`material-symbols-outlined text-[14px] ${
            remote.remoteCopyStale ? "text-error" : "text-primary"
          }`}
        >
          cloud_upload
        </span>
        {t("backups_remote_copy", {
          hours: remote.remoteCopyHoursAgo ?? 0,
        })}
        {remote.remoteCopyStale && (
          <span className="font-bold text-error">
            {t("backups_remote_stale")}
          </span>
        )}
      </p>
      <p className="flex items-center gap-1.5 font-label text-on-surface-variant text-xs">
        <span
          aria-hidden="true"
          className={`material-symbols-outlined text-[14px] ${
            remote.restoreCheckStale ? "text-error" : "text-primary"
          }`}
        >
          fact_check
        </span>
        {remote.lastRestoreCheckAt
          ? t("backups_restore_check", {
              count: remote.restoreCheckDaysAgo ?? 0,
            })
          : t("backups_restore_check_never")}
        {remote.restoreCheckStale && (
          <span className="font-bold text-error">
            {t("backups_restore_check_stale")}
          </span>
        )}
      </p>
    </div>
  );
}

const SHOP_FORM_DEFAULT = {
  shopName: "",
  shopMode: "repair_shop" as "repair_shop" | "ponto_only",
  address: "",
  shopTaxId: "",
  shopLocality: "",
  phone: "",
  countryCode: "PT",
  timezone: "",
  currency: "EUR",
  receiptFooter: "",
  intakeTerms: "",
  receiptPaper: "80mm" as "58mm" | "80mm" | "a4",
  receiptShowImei: true,
  receiptShowProblem: true,
  receiptShowSignature: true,
  receiptShowQr: true,
  receiptShowWarranty: true,
  labelSize: "40x20" as "40x20" | "57x32" | "62x29",
  printerMode: "browser" as "browser" | "escpos",
  printerHost: "",
  printerPort: "9100",
  printerHighContrast: false,
  monthlyRevenueGoal: "",
  reviewUrl: "",
};

function formsEqual(a: typeof SHOP_FORM_DEFAULT, b: typeof SHOP_FORM_DEFAULT) {
  return (Object.keys(a) as (keyof typeof a)[]).every((k) => a[k] === b[k]);
}

function textOrEmpty(value: string | null | undefined): string {
  return value ?? "";
}

function formFromSettings(shopSettings: ShopSettings) {
  const paper = shopSettings.receiptPaper as "58mm" | "80mm" | "a4" | null;
  const label = shopSettings.labelSize as "40x20" | "57x32" | "62x29" | null;
  return {
    shopName: textOrEmpty(shopSettings.shopName),
    shopMode: shopSettings.shopMode as "repair_shop" | "ponto_only",
    address: textOrEmpty(shopSettings.address),
    shopTaxId: textOrEmpty(shopSettings.shopTaxId),
    shopLocality: textOrEmpty(shopSettings.shopLocality),
    phone: textOrEmpty(shopSettings.phone),
    countryCode: shopSettings.countryCode ?? "PT",
    timezone: shopSettings.timezone ?? "",
    currency: shopSettings.currency ?? "EUR",
    receiptFooter: textOrEmpty(shopSettings.receiptFooter),
    intakeTerms: textOrEmpty(shopSettings.intakeTerms),
    receiptPaper: paper ?? "80mm",
    receiptShowImei: shopSettings.receiptShowImei ?? true,
    receiptShowProblem: shopSettings.receiptShowProblem ?? true,
    receiptShowSignature: shopSettings.receiptShowSignature ?? true,
    receiptShowQr: shopSettings.receiptShowQr ?? true,
    receiptShowWarranty: shopSettings.receiptShowWarranty ?? true,
    labelSize: label ?? "40x20",
    printerMode: (shopSettings.printerMode === "escpos"
      ? "escpos"
      : "browser") as "browser" | "escpos",
    printerHost: textOrEmpty(shopSettings.printerHost),
    // Kept as a string so clearing the field doesn't snap back to 9100 —
    // coerced to a number only on save / printer test.
    printerPort: String(shopSettings.printerPort ?? 9100),
    printerHighContrast: shopSettings.printerHighContrast ?? false,
    monthlyRevenueGoal: shopSettings.monthlyRevenueGoal?.toString() ?? "",
    reviewUrl: textOrEmpty(shopSettings.reviewUrl),
  };
}

export interface SettingsShopTabHandle {
  requestSubmit: () => void;
  reset: () => void;
}

interface SettingsShopTabProps {
  onDirtyChange: (dirty: boolean) => void;
  onSavingChange: (saving: boolean) => void;
  onToast: (message: string, type: "success" | "error") => void;
  ref?: React.Ref<SettingsShopTabHandle>;
}

/** true quando já houve caixa hoje (sessão aberta ou fechada no dia
 * operacional atual) — nesse caso o fuso não pode mudar (regra do
 * servidor: 409 CASH_SESSION_TODAY) e o campo fica desativado com a
 * explicação, em vez de falhar só ao gravar. */
function useCashSessionToday(): boolean {
  const [sessionToday, setSessionToday] = useState(false);
  useEffect(() => {
    let alive = true;
    api
      .get("/reports/cash/today-status")
      .then((res) => {
        if (alive) {
          setSessionToday(
            (res.data as { sessionToday?: boolean })?.sessionToday === true
          );
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  return sessionToday;
}

export default function SettingsShopTab({
  ref,
  onDirtyChange,
  onSavingChange,
  onToast,
}: SettingsShopTabProps) {
  const { t } = useTranslation();
  const formRef = useRef<HTMLFormElement>(null);

  const { shopSettings, fetchShopSettings, saveShopSettings } =
    useSettingsStore();
  const isPontoOnly = shopSettings?.shopMode === "ponto_only";
  const isDemo = useDemoMode();

  const [shopForm, setShopForm] = useState(SHOP_FORM_DEFAULT);
  const [shopFormInitial, setShopFormInitial] = useState(shopForm);
  const [goalError, setGoalError] = useState<string | null>(null);

  useImperativeHandle(ref, () => ({
    requestSubmit: () => formRef.current?.requestSubmit(),
    reset: () => setShopForm({ ...shopFormInitial }),
  }));

  // Latest form/initial read through a ref — depending on the states
  // themselves would re-fire this effect after every write (infinite loop).
  const formStateRef = useRef({ form: shopForm, initial: shopFormInitial });
  useEffect(() => {
    formStateRef.current = { form: shopForm, initial: shopFormInitial };
  });

  useEffect(() => {
    if (!shopSettings) {
      return;
    }
    // Reseeding on every store identity change would wipe in-progress edits
    // (e.g. a background refetch or the post-save refresh). Only take fresh
    // server data when the form is pristine.
    const { form: current, initial } = formStateRef.current;
    if (!formsEqual(current, initial)) {
      return;
    }
    const form = formFromSettings(shopSettings);
    // Identical normalized values → skip the writes (no new references).
    if (formsEqual(current, form)) {
      return;
    }
    setShopForm(form);
    setShopFormInitial(form);
    setGoalError(null);
  }, [shopSettings]);

  useEffect(() => {
    if (!shopSettings) {
      fetchShopSettings().catch((err) => {
        console.error("Failed to fetch shop settings:", err);
      });
    }
  }, [shopSettings, fetchShopSettings]);

  async function handleShopSubmit(e: FormEvent) {
    e.preventDefault();
    if (!shopForm.shopName.trim()) {
      onToast(t("settings_error_shop_name_required"), "error");
      return;
    }
    const parsedGoal = parseRevenueGoalInput(shopForm.monthlyRevenueGoal);
    if (parsedGoal === undefined) {
      // Never turn a typo into a silent `null` — keep the field and explain.
      setGoalError(t("shop_revenue_goal_invalid"));
      return;
    }
    setGoalError(null);
    onSavingChange(true);
    try {
      const payload = {
        ...shopForm,
        // "" no seletor = sem fuso explícito → null (deriva do país).
        timezone: shopForm.timezone || null,
        monthlyRevenueGoal: parsedGoal,
        printerHost: shopForm.printerHost.trim() || null,
        printerPort: Number(shopForm.printerPort) || 9100,
      };
      // intakeTerms/shopTaxId/shopLocality are omitted when untouched:
      // another workstation may have saved newer values since this form
      // loaded, and resending the stale copy would silently overwrite them.
      // An intentional clear still sends "" — the server stores it as null.
      const unchangedKeys = (
        ["intakeTerms", "shopTaxId", "shopLocality"] as const
      ).filter((key) => shopForm[key] === shopFormInitial[key]);
      const finalPayload = Object.fromEntries(
        Object.entries(payload).filter(
          ([key]) => !(unchangedKeys as readonly string[]).includes(key)
        )
      ) as Partial<typeof payload>;
      await saveShopSettings(finalPayload);
      setShopFormInitial({ ...shopForm });
      onDirtyChange(false);
      onToast(t("shop_config_saved"), "success");
    } catch {
      onToast(t("settings_save_error"), "error");
    } finally {
      onSavingChange(false);
    }
  }

  async function handlePrinterTest() {
    try {
      await api.post("/settings/printer-test", {
        host: shopForm.printerHost.trim() || undefined,
        port: Number(shopForm.printerPort) || 9100,
      });
      onToast(t("print_test_success"), "success");
    } catch {
      onToast(t("print_test_failed"), "error");
    }
  }

  const cashToday = useCashSessionToday();

  // O fuso decide o dia operacional do ponto — em modo ponto_only é a
  // única definição regional que interessa, por isso renderiza-se fora do
  // cartão regional (escondido nesse modo). Se o valor gravado não estiver
  // na lista curada (ex.: gravado pela API), entra como opção extra para o
  // seletor o conseguir mostrar.
  const tzOptions =
    shopForm.timezone &&
    !TIMEZONE_OPTIONS.some((o) => o.value === shopForm.timezone)
      ? [
          ...TIMEZONE_OPTIONS,
          { value: shopForm.timezone, label: shopForm.timezone },
        ]
      : TIMEZONE_OPTIONS;
  let timezoneField = (
    <Field label={t("timezone")}>
      <Select
        disabled={cashToday}
        id="shop-timezone"
        onChange={(e) => {
          setShopForm((f) => ({ ...f, timezone: e.target.value }));
          onDirtyChange(true);
        }}
        value={shopForm.timezone}
      >
        <option value="">{t("timezone_auto")}</option>
        {tzOptions.map((tz) => (
          <option key={tz.value} value={tz.value}>
            {tz.label}
          </option>
        ))}
      </Select>
    </Field>
  );
  if (cashToday) {
    timezoneField = (
      <>
        {timezoneField}
        <p className="-mt-2 mb-4 text-on-surface-variant text-xs">
          {t("timezone_cash_today")}
        </p>
      </>
    );
  }

  return (
    <form className="space-y-6" onSubmit={handleShopSubmit} ref={formRef}>
      <div className="rounded-2xl bg-surface-container-low p-5">
        <p className="mb-4 font-semibold text-on-surface text-sm">
          {t("shop_identity_label")}
        </p>
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Field label={t("shop_name")} required>
            <Input
              id="shop-name"
              onChange={(e) => {
                setShopForm((f) => ({ ...f, shopName: e.target.value }));
                onDirtyChange(true);
              }}
              placeholder="OficinaOS"
              required
              type="text"
              value={shopForm.shopName}
            />
          </Field>
          <Field label={t("shop_phone")}>
            <Input
              id="shop-phone"
              onChange={(e) => {
                setShopForm((f) => ({ ...f, phone: e.target.value }));
                onDirtyChange(true);
              }}
              placeholder={getPhonePlaceholder(shopForm.countryCode)}
              type="tel"
              value={shopForm.phone}
            />
          </Field>
          <Field label={t("shop_tax_id")}>
            <Input
              id="shop-tax-id"
              onChange={(e) => {
                setShopForm((f) => ({ ...f, shopTaxId: e.target.value }));
                onDirtyChange(true);
              }}
              placeholder="501234567"
              type="text"
              value={shopForm.shopTaxId}
            />
          </Field>
          <Field label={t("shop_locality")}>
            <Input
              id="shop-locality"
              onChange={(e) => {
                setShopForm((f) => ({ ...f, shopLocality: e.target.value }));
                onDirtyChange(true);
              }}
              placeholder="Porto"
              type="text"
              value={shopForm.shopLocality}
            />
          </Field>
        </div>
        <div className="mt-6" hidden={isDemo}>
          <Field hint={t("shop_mode_help")} label={t("shop_mode")}>
            <Select
              id="shop-mode"
              onChange={(e) => {
                setShopForm((f) => ({
                  ...f,
                  shopMode: e.target.value as "repair_shop" | "ponto_only",
                }));
                onDirtyChange(true);
              }}
              value={shopForm.shopMode}
            >
              <option value="repair_shop">{t("shop_mode_repair_shop")}</option>
              <option value="ponto_only">{t("shop_mode_ponto_only")}</option>
            </Select>
          </Field>
        </div>
        <div className="mt-6">
          <Field label={t("shop_address")}>
            <Textarea
              className="resize-none"
              id="shop-address"
              onChange={(e) => {
                setShopForm((f) => ({ ...f, address: e.target.value }));
                onDirtyChange(true);
              }}
              placeholder="Rua Augusta 123, Lisboa"
              rows={3}
              value={shopForm.address}
            />
          </Field>
        </div>
        <div className="mt-6" hidden={isPontoOnly}>
          <Field
            hint={t(
              "shop_review_url_help",
              "Link where customers leave a review (e.g. your Google Business review link). Optional — shown on the tracking page after delivery and in the delivered message"
            )}
            label={t("shop_review_url")}
          >
            <Input
              onChange={(e) => {
                setShopForm((f) => ({ ...f, reviewUrl: e.target.value }));
                onDirtyChange(true);
              }}
              placeholder="https://"
              type="url"
              value={shopForm.reviewUrl}
            />
          </Field>
        </div>
      </div>
      <div
        className="rounded-2xl bg-surface-container-low p-5"
        hidden={isPontoOnly}
      >
        <p className="mb-4 font-semibold text-on-surface text-sm">
          {t("regional_settings_label")}
        </p>
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Field label={t("country_code")}>
            <Select
              id="shop-country-code"
              onChange={(e) => {
                setShopForm((f) => ({
                  ...f,
                  countryCode: e.target.value,
                }));
                onDirtyChange(true);
              }}
              value={shopForm.countryCode}
            >
              {COUNTRIES.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.label}
                </option>
              ))}
            </Select>
          </Field>
          {!isPontoOnly && timezoneField}
          <Field label={t("currency")}>
            <Select
              id="shop-currency"
              onChange={(e) => {
                setShopForm((f) => ({ ...f, currency: e.target.value }));
                onDirtyChange(true);
              }}
              value={shopForm.currency}
            >
              {CURRENCIES.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("receipt_footer")}>
            <Input
              id="shop-receipt"
              onChange={(e) => {
                setShopForm((f) => ({ ...f, receiptFooter: e.target.value }));
                onDirtyChange(true);
              }}
              placeholder={t("receipt_footer_placeholder")}
              type="text"
              value={shopForm.receiptFooter}
            />
          </Field>
          <Field
            error={goalError}
            hint={t("shop_revenue_goal_help")}
            label={t("shop_revenue_goal")}
          >
            <Input
              id="shop-revenue-goal"
              inputMode="decimal"
              onChange={(e) => {
                setShopForm((f) => ({
                  ...f,
                  monthlyRevenueGoal: e.target.value,
                }));
                setGoalError(null);
                onDirtyChange(true);
              }}
              placeholder="2500"
              type="text"
              value={shopForm.monthlyRevenueGoal}
            />
          </Field>
        </div>
      </div>

      {isPontoOnly && (
        <div className="rounded-2xl bg-surface-container-low p-5">
          <p className="mb-4 font-semibold text-on-surface text-sm">
            {t("regional_settings_label")}
          </p>
          {timezoneField}
        </div>
      )}

      <div
        className="rounded-2xl bg-surface-container-low p-5"
        hidden={isPontoOnly}
      >
        <p className="mb-1 font-semibold text-on-surface text-sm">
          {t("intake_terms_title")}
        </p>
        <p className="mb-4 font-label text-on-surface-variant text-xs">
          {t("intake_terms_help")}
        </p>
        <Field label={t("intake_terms_label")}>
          <Textarea
            className="resize-y"
            id="shop-intake-terms"
            maxLength={4000}
            onChange={(e) => {
              setShopForm((f) => ({ ...f, intakeTerms: e.target.value }));
              onDirtyChange(true);
            }}
            placeholder={t("intake.terms_text")}
            rows={5}
            value={shopForm.intakeTerms}
          />
        </Field>
      </div>

      <div
        className="rounded-2xl bg-surface-container-low p-5"
        hidden={isPontoOnly}
      >
        <p className="mb-1 font-semibold text-on-surface text-sm">
          {t("print_settings_title")}
        </p>
        <p className="mb-4 font-label text-on-surface-variant text-xs">
          {t("print_settings_help")}
        </p>
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Field label={t("print_paper_label")}>
            <Select
              id="shop-receipt-paper"
              onChange={(e) => {
                setShopForm((f) => ({
                  ...f,
                  receiptPaper: e.target.value as typeof f.receiptPaper,
                }));
                onDirtyChange(true);
              }}
              value={shopForm.receiptPaper}
            >
              <option value="58mm">{t("print_paper_58")}</option>
              <option value="80mm">{t("print_paper_80")}</option>
              <option value="a4">{t("print_paper_a4")}</option>
            </Select>
          </Field>
          <Field label={t("print_label_size")}>
            <Select
              id="shop-label-size"
              onChange={(e) => {
                setShopForm((f) => ({
                  ...f,
                  labelSize: e.target.value as typeof f.labelSize,
                }));
                onDirtyChange(true);
              }}
              value={shopForm.labelSize}
            >
              <option value="40x20">40 × 20 mm</option>
              <option value="57x32">57 × 32 mm</option>
              <option value="62x29">62 × 29 mm</option>
            </Select>
          </Field>
        </div>
        <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-3">
          <Field label={t("print_method_label")}>
            <Select
              id="shop-printer-mode"
              onChange={(e) => {
                setShopForm((f) => ({
                  ...f,
                  printerMode: e.target.value as typeof f.printerMode,
                }));
                onDirtyChange(true);
              }}
              value={shopForm.printerMode}
            >
              <option value="browser">{t("print_method_browser")}</option>
              <option value="escpos">{t("print_method_escpos")}</option>
            </Select>
          </Field>
          {shopForm.printerMode === "escpos" && (
            <>
              <Field hint={t("print_host_help")} label={t("print_host")}>
                <Input
                  onChange={(e) => {
                    setShopForm((f) => ({ ...f, printerHost: e.target.value }));
                    onDirtyChange(true);
                  }}
                  placeholder="192.168.1.50"
                  type="text"
                  value={shopForm.printerHost}
                />
              </Field>
              <Field label={t("print_port")}>
                <Input
                  min={1}
                  onChange={(e) => {
                    setShopForm((f) => ({
                      ...f,
                      printerPort: e.target.value,
                    }));
                    onDirtyChange(true);
                  }}
                  placeholder="9100"
                  type="number"
                  value={shopForm.printerPort}
                />
              </Field>
            </>
          )}
        </div>
        <div className="mt-5 flex items-center gap-3">
          <span
            className="flex-1 font-medium text-on-surface-variant text-sm"
            id="print-high-contrast-label"
          >
            {t("print_high_contrast")}
            <span className="mt-0.5 block font-normal text-xs">
              {t("print_high_contrast_help")}
            </span>
          </span>
          <Switch
            ariaLabelledBy="print-high-contrast-label"
            checked={shopForm.printerHighContrast}
            id="print-high-contrast"
            onChange={(checked) => {
              setShopForm((f) => ({ ...f, printerHighContrast: checked }));
              onDirtyChange(true);
            }}
          />
        </div>
        {shopForm.printerMode === "escpos" && (
          <button
            className="mt-4 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-surface-container-high px-5 font-bold font-headline text-on-surface text-sm transition-colors hover:bg-surface-container"
            onClick={handlePrinterTest}
            type="button"
          >
            <span className="material-symbols-outlined text-[18px]">print</span>
            {t("print_test")}
          </button>
        )}
        <div className="mt-5 space-y-1">
          <p className="font-semibold text-on-surface text-sm">
            {t("print_sections_label")}
          </p>
          {(
            [
              ["receiptShowImei", "print_show_imei"],
              ["receiptShowProblem", "print_show_problem"],
              ["receiptShowSignature", "print_show_signature"],
              ["receiptShowQr", "print_show_qr"],
              ["receiptShowWarranty", "print_show_warranty"],
            ] as const
          ).map(([field, key]) => (
            <div className="flex items-center gap-3" key={field}>
              <span
                className="flex-1 font-medium text-on-surface-variant text-sm"
                id={`print-${field}-label`}
              >
                {t(key)}
              </span>
              <Switch
                ariaLabelledBy={`print-${field}-label`}
                checked={shopForm[field]}
                id={`print-${field}`}
                onChange={(checked) => {
                  setShopForm((f) => ({ ...f, [field]: checked }));
                  onDirtyChange(true);
                }}
              />
            </div>
          ))}
        </div>
      </div>

      {!isPontoOnly && <BackupStatusCard />}
    </form>
  );
}
