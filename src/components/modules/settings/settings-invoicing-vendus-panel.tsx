import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";

export interface VendusOptions {
  paymentMethods: { id: string; status: string | null; title: string | null }[];
  registers: {
    id: string;
    mode: string | null;
    title: string | null;
    type: string | null;
  }[];
}

interface SettingsInvoicingVendusPanelProps {
  apiKey: string;
  apiKeyError: string | null;
  busy: boolean;
  connected: boolean;
  error: string | null;
  isDemo: boolean;
  mode: "" | "normal" | "tests";
  onApiKeyChange: (value: string) => void;
  onDirty: () => void;
  onLookup: () => void;
  onModeChange: (value: "" | "normal" | "tests") => void;
  onPaymentMethodChange: (value: string) => void;
  onRegisterChange: (value: string) => void;
  options: VendusOptions | null;
  paymentMethodId: string;
  registerId: string;
  saving: boolean;
}

export default function SettingsInvoicingVendusPanel({
  apiKey,
  apiKeyError,
  busy,
  connected,
  error,
  isDemo,
  mode,
  onApiKeyChange,
  onDirty,
  onLookup,
  onModeChange,
  onPaymentMethodChange,
  onRegisterChange,
  options,
  paymentMethodId,
  registerId,
  saving,
}: SettingsInvoicingVendusPanelProps) {
  const { t } = useTranslation();
  const apiRegisters =
    options?.registers.filter((row) => row.type === "api") ?? [];
  const activePaymentMethods =
    options?.paymentMethods.filter((row) => row.status !== "off") ?? [];

  return (
    <div className="flex flex-col gap-3 rounded-xl bg-surface-container px-3 py-3">
      <Field
        error={apiKeyError}
        hint={t("invoicing.credentials_consent")}
        label={t("invoicing.api_key")}
      >
        <Input
          autoComplete="off"
          disabled={isDemo || saving}
          onChange={(e) => onApiKeyChange(e.target.value)}
          placeholder={
            connected
              ? t("invoicing.api_key_set")
              : t("invoicing.vendus_api_key_placeholder")
          }
          type="password"
          value={apiKey}
        />
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={isDemo || busy || saving || !apiKey.trim()}
          loading={busy}
          onClick={onLookup}
          size="sm"
          variant="secondary"
        >
          {t("invoicing.vendus_lookup")}
        </Button>
        {connected && (
          <span className="text-on-surface-variant text-xs">
            {t("invoicing.vendus_connected_hint")}
          </span>
        )}
      </div>
      {error && (
        <p className="rounded-lg bg-error-container px-3 py-2 text-on-error-container text-xs">
          {error}
        </p>
      )}
      {options && (
        <>
          <Field label={t("invoicing.vendus_register")}>
            <Select
              disabled={isDemo || saving}
              onChange={(e) => {
                onRegisterChange(e.target.value);
                onDirty();
              }}
              value={registerId}
            >
              <option value="">{t("invoicing.vendus_choose_register")}</option>
              {apiRegisters.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.title || row.id}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("invoicing.vendus_payment_method")}>
            <Select
              disabled={isDemo || saving}
              onChange={(e) => {
                onPaymentMethodChange(e.target.value);
                onDirty();
              }}
              value={paymentMethodId}
            >
              <option value="">
                {t("invoicing.vendus_choose_payment_method")}
              </option>
              {activePaymentMethods.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.title || row.id}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("invoicing.vendus_mode")}>
            <Select
              disabled={isDemo || saving}
              onChange={(e) => {
                onModeChange(e.target.value as "" | "normal" | "tests");
                onDirty();
              }}
              value={mode}
            >
              <option value="">{t("invoicing.vendus_choose_mode")}</option>
              <option value="normal">
                {t("invoicing.vendus_mode_normal")}
              </option>
              <option value="tests">{t("invoicing.vendus_mode_tests")}</option>
            </Select>
          </Field>
        </>
      )}
    </div>
  );
}
