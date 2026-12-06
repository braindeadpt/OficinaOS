import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "@/components/ui/icon";
import InsecureDownloadHint from "@/components/ui/insecure-download-hint";
import { useCan } from "@/hooks/use-can";
import { useFormatCurrency } from "@/hooks/use-format-currency";
import api, { fetchCsrfToken } from "@/lib/api";
import { isInsecureLanDownload } from "@/lib/insecure-download";

interface InventoryAtRow {
  code: string;
  description: string;
  partId?: string;
  quantity: number;
  totalValue: number | null;
  unitCost: number | null;
  warnings: string[];
}

interface InventoryAtPreview {
  endDate: string;
  rows: InventoryAtRow[];
  warnings: string[];
}

function defaultReferenceDate(): string {
  return `${new Date().getFullYear() - 1}-12-31`;
}

function saveXml(blob: Blob, date: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `inventario-at-${date}.xml`;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

async function excludedRowsFrom409(
  err: unknown
): Promise<InventoryAtRow[] | null> {
  const error = err as {
    code?: unknown;
    details?: { excludedRows?: unknown };
    response?: { data?: unknown; status?: number };
  };
  const is409 =
    error.response?.status === 409 ||
    error.code === "INVENTORY_AT_ROWS_EXCLUDED";
  if (!is409) {
    return null;
  }
  let data = error.response?.data;
  if (data instanceof Blob) {
    try {
      data = JSON.parse(await data.text());
    } catch {
      return [];
    }
  }
  const responseDetails =
    data && typeof data === "object"
      ? (data as { details?: { excludedRows?: unknown } }).details
      : undefined;
  const rows = (error.details ?? responseDetails)?.excludedRows;
  return Array.isArray(rows) ? (rows as InventoryAtRow[]) : [];
}

function inventoryExportParams(date: string, acceptExcluded: boolean) {
  const params: Record<string, string> = { date };
  if (acceptExcluded) {
    params.acceptExcluded = "true";
  }
  return params;
}

let exportTargetSeq = 0;

function newExportTarget() {
  exportTargetSeq += 1;
  return `inventory-at-export-${Date.now().toString(36)}-${exportTargetSeq}`;
}

function inventoryInlineExportUrl(date: string) {
  return `${api.defaults.baseURL ?? "/api"}/parts/inventory-at/export/inline/inventario-at-${date}.xml`;
}

function isSameOriginApi() {
  return (
    new URL(api.defaults.baseURL ?? "/api", window.location.origin).origin ===
    window.location.origin
  );
}

function hiddenInput(name: string, value: string) {
  const input = document.createElement("input");
  input.name = name;
  input.type = "hidden";
  input.value = value;
  return input;
}

function submitInlineExport(
  target: string,
  date: string,
  exportId: string,
  csrfToken: string
) {
  const form = document.createElement("form");
  form.action = inventoryInlineExportUrl(date);
  form.method = "post";
  form.target = target;
  form.append(
    hiddenInput("date", date),
    hiddenInput("exportId", exportId),
    hiddenInput("_csrf", csrfToken)
  );
  document.body.append(form);
  form.submit();
  form.remove();
}

export default function InventoryAtDialog({
  onClose,
}: {
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const fmt = useFormatCurrency();
  const canViewCost = useCan({ parts: ["viewCost"] });
  const [date, setDate] = useState(defaultReferenceDate());
  const [preview, setPreview] = useState<InventoryAtPreview | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);
  const [confirmingExcluded, setConfirmingExcluded] = useState(false);
  const [serverExcludedRows, setServerExcludedRows] = useState<
    InventoryAtRow[]
  >([]);
  const exportRequestSeq = useRef(0);

  useEffect(() => {
    exportRequestSeq.current += 1;
    setIsExporting(false);
    setConfirmingExcluded(false);
    setServerExcludedRows([]);
    if (!date) {
      setPreview(null);
      setIsLoading(false);
      setLoadFailed(false);
      return;
    }
    let cancelled = false;
    setIsLoading(true);
    setLoadFailed(false);
    api
      .get("/parts/inventory-at/preview", { params: { date } })
      .then((res) => {
        if (!cancelled) {
          setPreview(res.data as InventoryAtPreview);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPreview(null);
          setLoadFailed(true);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [date]);

  const warningLabel = (warning: string) =>
    t(`inventory_at.warning_${warning}`);
  const missingTaxId = preview?.warnings.includes("missing_tax_id") === true;
  const exportDisabled =
    !(date && canViewCost) || isExporting || missingTaxId || isLoading;

  const previewExcludedRows =
    preview?.rows.filter((row) => row.warnings.length > 0) ?? [];
  const excludedRows =
    serverExcludedRows.length > 0 ? serverExcludedRows : previewExcludedRows;

  const handleExportError = async (
    err: unknown,
    isCurrentRequest: () => boolean
  ) => {
    const rows = await excludedRowsFrom409(err);
    if (!isCurrentRequest()) {
      return;
    }
    if (rows?.length) {
      setServerExcludedRows(rows);
      setConfirmingExcluded(true);
    } else {
      setExportFailed(true);
    }
  };

  const exportBlob = async (
    acceptExcluded: boolean,
    isCurrentRequest: () => boolean
  ) => {
    setIsExporting(true);
    try {
      const res = await api.get("/parts/inventory-at/export", {
        params: inventoryExportParams(date, acceptExcluded),
        responseType: "blob",
      });
      if (isCurrentRequest()) {
        saveXml(res.data as Blob, date);
      }
    } catch (err) {
      await handleExportError(err, isCurrentRequest);
    } finally {
      if (isCurrentRequest()) {
        setIsExporting(false);
      }
    }
  };

  const exportInline = async (
    acceptExcluded: boolean,
    isCurrentRequest: () => boolean
  ) => {
    const target = newExportTarget();
    const exportWindow = window.open("about:blank", target);
    if (!exportWindow) {
      setExportFailed(true);
      return;
    }
    setIsExporting(true);
    try {
      const res = await api.post("/parts/inventory-at/export/prepare", {
        date,
        ...(acceptExcluded ? { acceptExcluded: true } : {}),
      });
      const exportId = (res.data as { exportId?: unknown }).exportId;
      const csrfToken = await fetchCsrfToken();
      if (!isCurrentRequest()) {
        exportWindow.close();
        return;
      }
      if (typeof exportId !== "string" || !csrfToken) {
        exportWindow.close();
        setExportFailed(true);
        return;
      }
      submitInlineExport(target, date, exportId, csrfToken);
    } catch (err) {
      exportWindow.close();
      await handleExportError(err, isCurrentRequest);
    } finally {
      if (isCurrentRequest()) {
        setIsExporting(false);
      }
    }
  };

  const handleExport = async (acceptExcluded = false) => {
    if (excludedRows.length > 0 && !acceptExcluded) {
      setConfirmingExcluded(true);
      return;
    }
    const requestSeq = exportRequestSeq.current + 1;
    exportRequestSeq.current = requestSeq;
    const isCurrentRequest = () => exportRequestSeq.current === requestSeq;
    setExportFailed(false);
    setConfirmingExcluded(false);
    if (isInsecureLanDownload() && isSameOriginApi()) {
      await exportInline(acceptExcluded, isCurrentRequest);
    } else {
      await exportBlob(acceptExcluded, isCurrentRequest);
    }
  };

  return (
    <div
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center px-4"
      role="dialog"
    >
      <button
        aria-label={t("close_modal")}
        className="absolute inset-0 bg-overlay"
        onClick={onClose}
        type="button"
      />
      <div className="modal-surface relative z-10 flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl bg-surface-container-lowest shadow-2xl">
        <div className="flex items-center justify-between border-outline-variant border-b px-6 py-4">
          <div>
            <h2 className="font-bold font-headline text-lg text-on-surface">
              {t("inventory_at.title")}
            </h2>
            <p className="text-on-surface-variant text-xs">
              {t("inventory_at.description")}
            </p>
          </div>
          <button
            aria-label={t("close_modal")}
            className="flex h-10 w-10 items-center justify-center rounded-full text-outline hover:bg-surface-container-high"
            onClick={onClose}
            type="button"
          >
            <Icon name="close" size="sm" />
          </button>
        </div>

        <div className="flex flex-col gap-3 border-outline-variant border-b px-6 py-4 sm:flex-row sm:items-end">
          <label className="flex flex-col gap-1 font-bold text-on-surface-variant text-xs uppercase">
            {t("inventory_at.reference_date")}
            <input
              className="min-h-11 rounded-xl border border-outline-variant bg-surface px-3 text-on-surface"
              onChange={(event) => setDate(event.target.value)}
              type="date"
              value={date}
            />
          </label>
          <div className="flex max-w-xl flex-col gap-1">
            <button
              className="flex min-h-11 items-center justify-center gap-2 self-start rounded-xl bg-primary px-4 font-bold text-on-primary text-sm disabled:cursor-not-allowed disabled:opacity-50"
              disabled={exportDisabled}
              onClick={() => {
                handleExport();
              }}
              type="button"
            >
              <Icon name="download" size="sm" />
              {isExporting
                ? t("inventory_at.exporting")
                : t("inventory_at.export_xml")}
            </button>
            <InsecureDownloadHint translationKey="inventory_at.insecure_download_hint" />
          </div>
        </div>

        <div className="overflow-auto px-6 py-4">
          {!date && (
            <div className="mb-3 rounded-xl bg-warning/10 px-4 py-3 text-on-surface text-sm">
              {t("inventory_at.date_required")}
            </div>
          )}
          {!canViewCost && (
            <div className="mb-3 rounded-xl bg-warning/10 px-4 py-3 text-on-surface text-sm">
              {t("inventory_at.no_cost_permission")}
            </div>
          )}
          {loadFailed && (
            <div className="mb-3 rounded-xl bg-error-container px-4 py-3 text-on-error-container text-sm">
              {t("inventory_at.load_error")}
            </div>
          )}
          {confirmingExcluded && excludedRows.length > 0 && (
            <div className="mb-3 rounded-xl bg-warning/10 px-4 py-3 text-on-surface text-sm">
              <p className="font-semibold">
                {t("inventory_at.incomplete_confirm")}
              </p>
              <p>
                {t("inventory_at.excluded_count", {
                  count: excludedRows.length,
                })}
              </p>
              <ul className="my-2 max-h-32 list-disc space-y-1 overflow-y-auto pl-5">
                {excludedRows.map((row) => (
                  <li key={row.partId ?? `${row.code}-${row.description}`}>
                    {row.code || "—"} — {row.description} (
                    {row.warnings.map(warningLabel).join(", ")})
                  </li>
                ))}
              </ul>
              <div className="flex gap-2">
                <button
                  className="rounded-xl bg-error px-3 py-2 font-bold text-on-error text-xs"
                  disabled={isExporting}
                  onClick={() => {
                    handleExport(true);
                  }}
                  type="button"
                >
                  {t("inventory_at.confirm_export_anyway")}
                </button>
                <button
                  className="rounded-xl border border-outline-variant px-3 py-2 font-bold text-xs"
                  onClick={() => setConfirmingExcluded(false)}
                  type="button"
                >
                  {t("cancel")}
                </button>
              </div>
            </div>
          )}
          {exportFailed && (
            <div className="mb-3 rounded-xl bg-error-container px-4 py-3 text-on-error-container text-sm">
              {t("inventory_at.export_error")}
            </div>
          )}
          {isLoading && <p>{t("loading")}</p>}
          {!isLoading && preview?.warnings.length ? (
            <div className="mb-3 rounded-xl bg-error-container px-4 py-3 text-on-error-container text-sm">
              {preview.warnings.map((warning) => (
                <p key={warning}>{warningLabel(warning)}</p>
              ))}
            </div>
          ) : null}
          {!isLoading && preview && (
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="text-on-surface-variant text-xs uppercase">
                  <th className="py-2">{t("inventory_at.code")}</th>
                  <th className="py-2">
                    {t("inventory_at.description_label")}
                  </th>
                  <th className="py-2 text-right">{t("quantity")}</th>
                  <th className="py-2 text-right">{t("inventory_at.value")}</th>
                  <th className="py-2">{t("inventory_at.warnings")}</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((row) => (
                  <tr
                    className="border-outline-variant border-t"
                    key={row.partId ?? `${row.code}-${row.description}`}
                  >
                    <td className="py-2 font-mono">{row.code || "—"}</td>
                    <td className="py-2">{row.description}</td>
                    <td className="py-2 text-right font-mono">
                      {row.quantity}
                    </td>
                    <td className="py-2 text-right font-mono">
                      {row.totalValue === null ? "—" : fmt(row.totalValue)}
                    </td>
                    <td className="py-2 text-error text-xs">
                      {row.warnings.map((warning) => (
                        <p key={warning}>{warningLabel(warning)}</p>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {!isLoading && preview?.rows.length === 0 && (
            <p className="py-8 text-center text-on-surface-variant">
              {t("inventory_at.empty")}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
