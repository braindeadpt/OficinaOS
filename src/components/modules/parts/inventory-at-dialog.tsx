import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "@/components/ui/icon";
import { useCan } from "@/hooks/use-can";
import { useFormatCurrency } from "@/hooks/use-format-currency";
import api from "@/lib/api";

interface InventoryAtRow {
  code: string;
  description: string;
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

  useEffect(() => {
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

  const handleExport = async () => {
    setExportFailed(false);
    setIsExporting(true);
    try {
      const res = await api.get("/parts/inventory-at/export", {
        params: { date },
        responseType: "blob",
      });
      saveXml(res.data as Blob, date);
    } catch {
      setExportFailed(true);
    } finally {
      setIsExporting(false);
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
          <button
            className="flex min-h-11 items-center justify-center gap-2 rounded-xl bg-primary px-4 font-bold text-on-primary text-sm disabled:cursor-not-allowed disabled:opacity-50"
            disabled={exportDisabled}
            onClick={handleExport}
            type="button"
          >
            <Icon name="download" size="sm" />
            {isExporting
              ? t("inventory_at.exporting")
              : t("inventory_at.export_xml")}
          </button>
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
                    key={`${row.code}-${row.description}`}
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
