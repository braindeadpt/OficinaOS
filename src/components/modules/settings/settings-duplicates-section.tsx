import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import api, { getErrorMessage } from "@/lib/api";

interface DuplicateCustomer {
  createdAt: string;
  email: string | null;
  id: string;
  jobCount: number;
  name: string;
  phone: string;
  saleCount: number;
  taxId: string | null;
  whatsappConsent: boolean;
}

interface DuplicateGroup {
  customers: DuplicateCustomer[];
  normalizedPhone: string;
}

interface MergePreview {
  address?: string | null;
  consentConflict: boolean;
  email: string | null;
  jobCount: number;
  mergedNotesLost: boolean;
  notes?: string | null;
  notesFingerprint: string;
  notesFrom: "keep" | "merged" | "combined" | null;
  saleCount: number;
  taxId: string | null;
  whatsappConsent: boolean;
}

function MergePreviewPanel({
  busy,
  confirmConsent,
  data,
  onCancel,
  onConfirm,
  onConfirmConsentChange,
}: {
  busy: boolean;
  confirmConsent: boolean;
  data: MergePreview;
  onCancel: () => void;
  onConfirm: () => void;
  onConfirmConsentChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="mt-3 rounded-lg bg-surface-container p-3 text-sm">
      <p className="font-medium text-on-surface">
        {t("duplicates.preview_title")}
      </p>
      <ul className="mt-1 text-on-surface-variant">
        <li>
          {t("duplicates.preview_counts", {
            jobs: data.jobCount,
            sales: data.saleCount,
          })}
        </li>
        <li>{t("duplicates.preview_email", { value: data.email ?? "—" })}</li>
        <li>{t("duplicates.preview_taxid", { value: data.taxId ?? "—" })}</li>
        {data.address === undefined ? null : (
          <li>
            {t("duplicates.preview_address", { value: data.address ?? "—" })}
          </li>
        )}
        {data.notes === undefined ? null : (
          <li className="whitespace-pre-wrap">
            {t("duplicates.preview_notes", { value: data.notes ?? "—" })}
          </li>
        )}
        {data.notes !== undefined && data.notesFrom === "combined" ? (
          <li>{t("duplicates.preview_notes_combined")}</li>
        ) : null}
        {data.notes !== undefined && data.mergedNotesLost ? (
          <li className="text-warning">{t("duplicates.preview_notes_lost")}</li>
        ) : null}
        <li>
          {data.whatsappConsent || (data.consentConflict && confirmConsent)
            ? t("duplicates.preview_consent_yes")
            : t("duplicates.preview_consent_no")}
        </li>
      </ul>
      {data.consentConflict ? (
        <div className="mt-2 rounded-lg border border-warning/40 bg-warning/5 p-2 text-xs">
          <Field horizontal label={t("duplicates.consent_conflict_warning")}>
            <Checkbox
              checked={confirmConsent}
              disabled={busy}
              onChange={(e) => onConfirmConsentChange(e.target.checked)}
            />
          </Field>
        </div>
      ) : null}
      <div className="mt-2 flex gap-2">
        <Button disabled={busy} onClick={onConfirm} size="sm">
          {t("duplicates.confirm_merge")}
        </Button>
        <Button
          disabled={busy}
          onClick={onCancel}
          size="sm"
          variant="secondary"
        >
          {t("cancel")}
        </Button>
      </div>
    </div>
  );
}

/**
 * Possíveis duplicados por número normalizado (issue #77): relatório
 * informativo com junção manual par a par. A pré-visualização mostra o
 * que fica antes de confirmar; a junção é auditada no servidor.
 */
export default function SettingsDuplicatesSection() {
  const { t } = useTranslation();
  const [groups, setGroups] = useState<DuplicateGroup[] | null>(null);
  const [preview, setPreview] = useState<{
    data: MergePreview;
    groupKey: string;
    keepId: string;
    mergedId: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmConsent, setConfirmConsent] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await api.get("/customers/duplicates");
      setGroups(res.data.groups ?? []);
    } catch {
      setGroups([]);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  async function openPreview(
    groupKey: string,
    keepId: string,
    mergedId: string
  ) {
    setBusy(true);
    try {
      const res = await api.post("/customers/merge/preview", {
        keepId,
        mergedId,
      });
      // O visto de confirmação de consentimento recomeça sempre desligado —
      // é uma decisão consciente do operador, nunca um arrasto de estado.
      setConfirmConsent(false);
      setPreview({ data: res.data, groupKey, keepId, mergedId });
    } catch (err) {
      toast.error(getErrorMessage(err, t("duplicates.error")));
    } finally {
      setBusy(false);
    }
  }

  async function confirmMerge() {
    if (!preview) {
      return;
    }
    setBusy(true);
    try {
      await api.post("/customers/merge", {
        confirmConsent,
        keepId: preview.keepId,
        mergedId: preview.mergedId,
        notesFingerprint: preview.data.notesFingerprint,
      });
      toast.success(t("duplicates.merged"));
      setPreview(null);
      setConfirmConsent(false);
      await refresh();
    } catch (err) {
      toast.error(getErrorMessage(err, t("duplicates.error")));
    } finally {
      setBusy(false);
    }
  }

  if (groups === null) {
    return null;
  }

  return (
    <div className="rounded-xl border border-outline-variant bg-surface p-4">
      <p className="font-medium text-on-surface text-sm">
        {t("duplicates.title")}
      </p>
      <p className="mt-1 text-on-surface-variant text-xs">
        {t("duplicates.hint")}
      </p>
      {groups.length === 0 ? (
        <p className="mt-3 text-on-surface-variant text-sm">
          {t("duplicates.none")}
        </p>
      ) : (
        <div className="mt-3 flex flex-col gap-4">
          {groups.map((group) => (
            <div
              className="rounded-lg border border-outline-variant p-3"
              key={group.normalizedPhone}
            >
              <p className="mb-2 text-on-surface-variant text-xs">
                {t("duplicates.same_number", {
                  number: group.normalizedPhone,
                })}
              </p>
              <div className="flex flex-col gap-2">
                {group.customers.map((customer) => {
                  const others = group.customers.filter(
                    (c) => c.id !== customer.id
                  );
                  return (
                    <div
                      className="flex flex-wrap items-center justify-between gap-2"
                      key={customer.id}
                    >
                      <div className="text-sm">
                        <span className="font-medium text-on-surface">
                          {customer.name}
                        </span>{" "}
                        <span className="text-on-surface-variant">
                          {customer.phone} ·{" "}
                          {t("duplicates.counts", {
                            jobs: customer.jobCount,
                            sales: customer.saleCount,
                          })}
                          {customer.email ? ` · ${customer.email}` : ""}
                          {customer.taxId ? ` · ${customer.taxId}` : ""}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {others.map((other) => (
                          <Button
                            disabled={busy}
                            key={other.id}
                            onClick={() =>
                              openPreview(
                                group.normalizedPhone,
                                customer.id,
                                other.id
                              )
                            }
                            size="sm"
                            variant="secondary"
                          >
                            {others.length === 1
                              ? t("duplicates.keep_this")
                              : t("duplicates.keep_this_merge", {
                                  name: other.name,
                                })}
                          </Button>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
              {preview?.groupKey === group.normalizedPhone ? (
                <MergePreviewPanel
                  busy={busy}
                  confirmConsent={confirmConsent}
                  data={preview.data}
                  onCancel={() => {
                    setPreview(null);
                    setConfirmConsent(false);
                  }}
                  onConfirm={confirmMerge}
                  onConfirmConsentChange={setConfirmConsent}
                />
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
