import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import api, { type ApiError, getErrorMessage } from "@/lib/api";
import { useDemoMode } from "@/lib/demo";

interface InvoicingStatus {
  account: string | null;
  enabled: boolean;
  fiscalRegion: "ACORES" | "CONTINENTE" | "MADEIRA";
  module: boolean;
  normalRatePercent: number;
  provider: "invoicexpress" | "moloni";
  status: "connected" | "needs_reauth" | "revoked" | "disconnected" | "unknown";
  taxName: string;
  tradeInAutoPurgeYears: number | null;
}

const TAX_NAMES = ["IVA23", "IVA22", "IVA16"] as const;

function statusKey(status: InvoicingStatus["status"]): string {
  if (status === "connected") {
    return "invoicing.status_connected";
  }
  if (status === "needs_reauth" || status === "revoked") {
    return "invoicing.status_needs_reauth";
  }
  if (status === "unknown") {
    return "invoicing.status_unknown";
  }
  return "invoicing.status_disconnected";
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
  const [provider, setProvider] = useState("invoicexpress");
  const [account, setAccount] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [apiKeyError, setApiKeyError] = useState<string | null>(null);
  const [taxName, setTaxName] = useState("IVA23");
  const [fiscalRegion, setFiscalRegion] = useState<
    "ACORES" | "CONTINENTE" | "MADEIRA"
  >("CONTINENTE");
  const [autoPurgeYears, setAutoPurgeYears] = useState("");

  const refresh = useCallback(async () => {
    try {
      const res = await api.get<InvoicingStatus>("/settings/invoicing");
      setStatus(res.data);
      setEnabled(res.data.enabled);
      setProvider(res.data.provider ?? "invoicexpress");
      setAccount(res.data.account ?? "");
      setTaxName(res.data.taxName || "IVA23");
      setFiscalRegion(res.data.fiscalRegion || "CONTINENTE");
      setAutoPurgeYears(
        res.data.tradeInAutoPurgeYears
          ? String(res.data.tradeInAutoPurgeYears)
          : ""
      );
      setApiKey("");
      setApiKeyError(null);
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    refresh().catch(() => null);
  }, [refresh]);

  async function handleSave() {
    setBusy(true);
    setApiKeyError(null);
    try {
      await api.put("/settings/invoicing", {
        enabled,
        fiscalRegion,
        taxName,
        tradeInAutoPurgeYears:
          autoPurgeYears.trim() === "" ? null : Number(autoPurgeYears),
        ...(apiKey.trim() || account.trim() !== (status?.account ?? "")
          ? { account: account.trim(), apiKey: apiKey.trim() }
          : {}),
      });
      await refresh();
      onDirtyChange?.(false);
      onToast(t("invoicing.saved"), "success");
    } catch (err) {
      const fieldError = apiKeyErrorFrom(err);
      if (fieldError) {
        setApiKeyError(t(fieldError));
      }
      onToast(getErrorMessage(err, t("invoicing.save_failed")), "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleDisconnect() {
    setBusy(true);
    try {
      await api.delete("/settings/invoicing/connection");
      await refresh();
      onDirtyChange?.(false);
      onToast(t("invoicing.disconnected"), "success");
    } catch (err) {
      onToast(getErrorMessage(err, t("invoicing.disconnect_failed")), "error");
    } finally {
      setBusy(false);
    }
  }

  if (!(status?.module || isDemo)) {
    return null;
  }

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

      {status && (
        <div className="flex items-center justify-between gap-3">
          <p className="font-medium text-on-surface text-sm">
            {t("invoicing.status")}
          </p>
          <span className="text-on-surface-variant text-sm">
            {t(statusKey(status.status))}
          </span>
        </div>
      )}

      <Field label={t("invoicing.provider")}>
        <Select
          disabled={isDemo}
          onChange={(e) => setProvider(e.target.value)}
          value={provider}
        >
          <option value="invoicexpress">InvoiceXpress</option>
          <option disabled value="moloni">
            {t("invoicing.provider_moloni_soon")}
          </option>
        </Select>
      </Field>

      <Field label={t("invoicing.account")}>
        <Input
          autoComplete="off"
          disabled={isDemo}
          onChange={(e) => {
            setAccount(e.target.value);
            onDirtyChange?.(true);
          }}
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
          onChange={(e) => {
            setApiKey(e.target.value);
            setApiKeyError(null);
            onDirtyChange?.(true);
          }}
          placeholder={
            status?.status === "connected"
              ? t("invoicing.api_key_set")
              : t("invoicing.api_key_placeholder")
          }
          type="password"
          value={apiKey}
        />
      </Field>

      <Field label={t("invoicing.fiscal_region")}>
        <Select
          disabled={isDemo}
          onChange={(e) => {
            const region = e.target.value as typeof fiscalRegion;
            setFiscalRegion(region);
            setTaxName(
              { ACORES: "IVA16", CONTINENTE: "IVA23", MADEIRA: "IVA22" }[region]
            );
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

      <Field label={t("invoicing.tax_name")}>
        <Select
          disabled={isDemo}
          onChange={(e) => {
            setTaxName(e.target.value);
            onDirtyChange?.(true);
          }}
          value={taxName}
        >
          {TAX_NAMES.map((rate) => (
            <option key={rate} value={rate}>
              {rate}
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
        <Button disabled={busy || isDemo} icon="save" onClick={handleSave}>
          {t("save")}
        </Button>
      </div>
    </div>
  );
}
