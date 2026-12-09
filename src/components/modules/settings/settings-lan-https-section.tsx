import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import api, { getErrorMessage } from "@/lib/api";

interface LanHttpsStatus {
  certificateIssuedAt: string | null;
  certificateValidUntil: string | null;
  configuredMode: string;
  dns: {
    checkedAt: string | null;
    detail: string | null;
    status: string;
  };
  hostname: string | null;
  httpPort: number;
  ipAddress: string | null;
  lastError: string | null;
  listener: {
    certificateExpiresAt: string | null;
    certificateLoaded: boolean;
    listening: boolean;
    port: number;
  };
  manualConfigured: boolean;
  mode: "cloud" | "manual" | "off";
  moduleEnabled: boolean;
  port: number | null;
  renewAfter: string | null;
  url: string | null;
}

function dnsBadgeVariant(status: string): "error" | "secondary" | "success" {
  if (status === "ok") {
    return "success";
  }
  if (status === "fail") {
    return "error";
  }
  return "secondary";
}

function modeLabel(status: LanHttpsStatus, t: (key: string) => string): string {
  if (status.moduleEnabled) {
    return t("lan_https_mode_pro");
  }
  if (status.mode === "manual") {
    return t("lan_https_mode_manual");
  }
  return t("lan_https_mode_off");
}

function copyTextFallback(value: string): boolean {
  const scratch = document.createElement("textarea");
  scratch.value = value;
  scratch.style.position = "fixed";
  scratch.style.opacity = "0";
  document.body.appendChild(scratch);
  scratch.select();
  const copied = document.execCommand("copy");
  scratch.remove();
  return copied;
}

function ManualCertificateForm({
  manualConfigured,
  onStatus,
  onToast,
}: {
  manualConfigured: boolean;
  onStatus: (status: LanHttpsStatus) => void;
  onToast: (msg: string, type: "success" | "error") => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [hostname, setHostname] = useState("");
  const [certificatePem, setCertificatePem] = useState("");
  const [keyPem, setKeyPem] = useState("");

  async function installManual() {
    setBusy(true);
    try {
      // O estado do ecrã pode estar velho; esta verificação imediata evita
      // enviar a chave privada por HTTP se outro operador já ativou HTTPS.
      const current = await api.get<LanHttpsStatus>("/settings/lan-https");
      const replacementRequired =
        current.data.manualConfigured &&
        current.data.listener.certificateLoaded;
      if (replacementRequired && window.location.protocol !== "https:") {
        const guidance = current.data.url ? ` ${current.data.url}` : "";
        onToast(`${t("errors.lan_https_tls_required")}${guidance}`, "error");
        return;
      }
      const res = await api.post<LanHttpsStatus>("/settings/lan-https/manual", {
        certificatePem,
        hostname: hostname.trim() || undefined,
        keyPem,
      });
      onStatus(res.data);
      setCertificatePem("");
      setKeyPem("");
      onToast(t("lan_https_manual_success"), "success");
    } catch (err) {
      onToast(getErrorMessage(err, t("lan_https_manual_failed")), "error");
    } finally {
      setBusy(false);
    }
  }

  async function removeManual() {
    setBusy(true);
    try {
      const res = await api.delete<LanHttpsStatus>(
        "/settings/lan-https/manual"
      );
      onStatus(res.data);
      onToast(t("lan_https_manual_removed"), "success");
    } catch (err) {
      onToast(
        getErrorMessage(err, t("lan_https_manual_remove_failed")),
        "error"
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="border-outline-variant border-t pt-3">
      <div className="mb-2 font-medium text-on-surface text-sm">
        {t("lan_https_manual_title")}
      </div>
      <p className="mb-3 text-on-surface-variant text-xs">
        {t("lan_https_manual_hint")}
      </p>
      <Field label={t("lan_https_hostname")}>
        <Input
          autoComplete="off"
          onChange={(e) => setHostname(e.target.value)}
          placeholder="loja.exemplo.local"
          value={hostname}
        />
      </Field>
      <Field label={t("lan_https_certificate")}>
        <Textarea
          autoComplete="off"
          onChange={(e) => setCertificatePem(e.target.value)}
          rows={5}
          spellCheck={false}
          value={certificatePem}
        />
      </Field>
      <Field label={t("lan_https_private_key")}>
        <Textarea
          autoComplete="off"
          onChange={(e) => setKeyPem(e.target.value)}
          rows={5}
          spellCheck={false}
          value={keyPem}
        />
      </Field>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          disabled={busy || !(certificatePem.trim() && keyPem.trim())}
          icon="upload"
          onClick={installManual}
        >
          {t("lan_https_install_manual")}
        </Button>
        {manualConfigured && (
          <Button disabled={busy} onClick={removeManual} variant="destructive">
            {t("lan_https_remove_manual")}
          </Button>
        )}
      </div>
    </div>
  );
}

function LanHttpsDetails({ status }: { status: LanHttpsStatus }) {
  const { t } = useTranslation();
  const expiry = status.certificateValidUntil
    ? new Date(status.certificateValidUntil)
    : null;
  const expiringSoon =
    expiry !== null && expiry.getTime() - Date.now() < 30 * 24 * 60 * 60 * 1000;

  return (
    <dl className="mb-3 grid grid-cols-1 gap-2 text-sm">
      <div className="flex justify-between gap-3">
        <dt className="text-on-surface-variant">{t("lan_https_mode")}</dt>
        <dd className="text-on-surface">{modeLabel(status, t)}</dd>
      </div>
      <div className="flex justify-between gap-3">
        <dt className="text-on-surface-variant">
          {t("lan_https_valid_until")}
        </dt>
        <dd className="text-on-surface">
          {expiry ? expiry.toLocaleString() : t("lan_https_no_certificate")}
          {expiringSoon && expiry ? ` · ${t("lan_https_expiring_soon")}` : ""}
        </dd>
      </div>
      {status.renewAfter && (
        <div className="flex justify-between gap-3">
          <dt className="text-on-surface-variant">
            {t("lan_https_next_renewal")}
          </dt>
          <dd className="text-on-surface">
            {new Date(status.renewAfter).toLocaleDateString()}
          </dd>
        </div>
      )}
      <div className="flex justify-between gap-3">
        <dt className="text-on-surface-variant">{t("lan_https_dns_check")}</dt>
        <dd className="text-right">
          <Badge variant={dnsBadgeVariant(status.dns.status)}>
            {t(`lan_https_dns_${status.dns.status}`)}
          </Badge>
          {status.dns.detail && (
            <div className="mt-1 font-mono text-on-surface-variant text-xs">
              {status.dns.detail}
            </div>
          )}
        </dd>
      </div>
    </dl>
  );
}

function DnsFailureHelp({ status }: { status: LanHttpsStatus }) {
  const { t } = useTranslation();
  return (
    <div className="mb-3 rounded-xl border border-warning/30 bg-warning-container px-4 py-3 text-on-warning-container text-xs">
      <p className="mb-1 font-semibold">{t("lan_https_dns_fail_title")}</p>
      <p>{t("lan_https_dns_fail_explanation")}</p>
      <p className="mt-2">{t("lan_https_dns_fail_steps")}</p>
      {status.ipAddress && (
        <p className="mt-2 font-mono">
          http://{status.ipAddress}:{status.httpPort}
        </p>
      )}
    </div>
  );
}

export default function SettingsLanHttpsSection({
  onToast,
  refreshNonce,
}: {
  onToast: (msg: string, type: "success" | "error") => void;
  refreshNonce: number;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<LanHttpsStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const lastNonceRef = useRef(refreshNonce);

  const refresh = useCallback(async () => {
    try {
      const res = await api.get<LanHttpsStatus>("/settings/lan-https");
      setStatus(res.data);
    } catch (err) {
      onToast(getErrorMessage(err, t("errors.generic")), "error");
    }
  }, [onToast, t]);

  useEffect(() => {
    refresh().catch(() => undefined);
  }, [refresh]);

  useEffect(() => {
    if (refreshNonce === lastNonceRef.current) {
      return;
    }
    lastNonceRef.current = refreshNonce;
    refresh().catch(() => undefined);
  }, [refreshNonce, refresh]);

  async function copyUrl() {
    if (!status?.url) {
      return;
    }
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(status.url);
      } else if (!copyTextFallback(status.url)) {
        throw new Error("copy failed");
      }
      onToast(t("lan_https_copied"), "success");
    } catch {
      onToast(t("lan_https_copy_failed"), "error");
    }
  }

  async function runRefresh() {
    setBusy(true);
    try {
      const res = await api.post<LanHttpsStatus>("/settings/lan-https/refresh");
      setStatus(res.data);
      onToast(t("lan_https_refresh_success"), "success");
    } catch (err) {
      onToast(getErrorMessage(err, t("lan_https_refresh_failed")), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-2xl bg-surface-container-low p-4">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div className="font-semibold text-on-surface text-sm">
          {t("lan_https_title")}
        </div>
        {status && (
          <Badge
            variant={
              status.listener.certificateLoaded ? "success" : "secondary"
            }
          >
            {status.listener.certificateLoaded
              ? t("lan_https_active")
              : t("lan_https_inactive")}
          </Badge>
        )}
      </div>
      <p className="mb-3 text-on-surface-variant text-xs">
        {t("lan_https_hint")}
      </p>

      {status?.url && (
        <div className="mb-3 rounded-xl bg-surface-container-high px-4 py-3">
          <div className="break-all font-mono text-on-surface text-sm">
            {status.url}
          </div>
          <div className="mt-2">
            <Button
              icon="content_copy"
              onClick={copyUrl}
              size="sm"
              variant="secondary"
            >
              {t("lan_https_copy")}
            </Button>
          </div>
        </div>
      )}

      {status && <LanHttpsDetails status={status} />}
      {status?.dns.status === "fail" && <DnsFailureHelp status={status} />}
      {status?.lastError && (
        <p className="mb-3 rounded-xl bg-error-container px-3 py-2 text-on-error-container text-xs">
          {status.lastError}
        </p>
      )}

      <div className="mb-3 flex gap-2">
        <Button
          disabled={busy}
          icon="sync"
          onClick={runRefresh}
          variant="secondary"
        >
          {t("lan_https_check_now")}
        </Button>
      </div>

      {status && !status.moduleEnabled && (
        <ManualCertificateForm
          manualConfigured={status.manualConfigured}
          onStatus={setStatus}
          onToast={onToast}
        />
      )}
    </div>
  );
}
