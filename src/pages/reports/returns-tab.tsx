import type { TtrBucket } from "@shared/types/reports";
import { useTranslation } from "react-i18next";
import { Histogram } from "@/components/ui/histogram";
import { MetricCard } from "@/components/ui/metric-card";
import { StackedBar } from "@/components/ui/stacked-bar";
import { useCan } from "@/hooks/use-can";
import { useFormatCurrency } from "@/hooks/use-format-currency";
import { FAULT_TONES } from "@/lib/category-display";
import { downloadCsv } from "@/lib/export-csv";
import { formatNumber } from "@/lib/format";
import { useReportsStore } from "@/stores/reports";

const TTR_BUCKET_LABELS: Record<TtrBucket, string> = {
  "0-7d": "reports.ttr_0_7d",
  "8-30d": "reports.ttr_8_30d",
  "31-60d": "reports.ttr_31_60d",
  "61-90d": "reports.ttr_61_90d",
  "90d+": "reports.ttr_90d_plus",
};

function changeDetail(pct: number | undefined): string {
  if (pct === undefined) {
    return "";
  }
  return `${pct > 0 ? "+" : ""}${formatNumber(pct, 1)}%`;
}

export default function ReturnsTab() {
  const { t } = useTranslation();
  const fmt = useFormatCurrency();
  const state = useReportsStore((s) => s.returns);
  const canViewShop = useCan({ returns: ["viewShop"] });

  if (state.loading) {
    return (
      <div className="py-12 text-center text-on-surface-variant">
        {t("loading")}
      </div>
    );
  }

  if (state.error) {
    return <div className="py-12 text-center text-error">{state.error}</div>;
  }

  if (!state.data) {
    return (
      <div className="py-12 text-center text-on-surface-variant">
        {t("reports.noData")}
      </div>
    );
  }

  const {
    summary,
    byFaultCategory,
    byRepairType,
    byTechnician,
    ttrDistribution,
  } = state.data;

  const exportCsv = () => {
    const hasTech = canViewShop && byTechnician.length > 0;
    downloadCsv(
      `returns-${new Date().toISOString().slice(0, 10)}.csv`,
      hasTech
        ? [
            t("reports.technician"),
            t("reports.jobsDelivered"),
            t("reports.claimsCount"),
            t("reports.returnRate"),
            t("reports.dominantFault"),
          ]
        : [t("reports.faultCategory"), t("reports.count")],
      hasTech
        ? byTechnician.map((tech) => [
            tech.technicianName,
            tech.jobsDelivered,
            tech.claimsCount,
            `${tech.returnRate}%`,
            tech.dominantFault,
          ])
        : byFaultCategory.map((fc) => [fc.faultCategory, fc.count])
    );
  };

  const canExport =
    (canViewShop && byTechnician.length > 0) || byFaultCategory.length > 0;

  return (
    <div className="space-y-6">
      {canExport && (
        <div className="flex justify-end">
          <button
            className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-surface-container-high px-4 font-medium text-on-surface text-sm transition-colors hover:bg-surface-container-highest"
            onClick={exportCsv}
            type="button"
          >
            <span className="material-symbols-outlined text-[18px]">
              download
            </span>
            {t("reports.export_csv")}
          </button>
        </div>
      )}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <MetricCard
          detail={changeDetail(summary.totalReturnsChangePercent)}
          icon="cached"
          label={t("reports.totalReturns")}
          value={String(summary.totalReturns)}
        />
        {summary.warrantyReturnRate !== undefined && (
          <MetricCard
            detail={changeDetail(summary.warrantyReturnRateChangePercent)}
            icon="autorenew"
            label={t("reports.warrantyReturnRate")}
            unit="%"
            value={formatNumber(summary.warrantyReturnRate, 1)}
          />
        )}
        {summary.netWarrantyCost !== undefined && (
          <MetricCard
            detail={changeDetail(summary.netWarrantyCostChangePercent)}
            icon="payments"
            label={t("reports.netWarrantyCost")}
            value={fmt(summary.netWarrantyCost)}
          >
            <p className="text-on-surface-variant text-xs">
              {t("reports.warrantyCostFootnote")}
            </p>
          </MetricCard>
        )}
        <MetricCard
          detail={changeDetail(summary.avgTimeToReturnChangePercent)}
          icon="schedule"
          label={t("reports.avgTimeToReturn")}
          unit={t("reports.days")}
          value={formatNumber(summary.avgTimeToReturnDays, 1)}
        />
      </div>

      {byFaultCategory.length > 0 && (
        <div>
          <h2 className="mb-3 font-bold text-on-surface text-sm uppercase tracking-wide">
            {t("reports.faultCategory")}
          </h2>
          <div className="space-y-2">
            {byFaultCategory.map((fc) => (
              <div
                className="flex items-center gap-3 rounded-lg bg-surface-container-low px-4 py-2"
                key={fc.faultCategory}
              >
                <span
                  className={`inline-block size-3 rounded-full ${FAULT_TONES[fc.faultCategory]}`}
                />
                <span className="flex-1 font-medium text-on-surface text-sm">
                  {fc.faultCategory}
                </span>
                <span className="text-on-surface-variant text-sm tabular-nums">
                  {fc.count}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {byRepairType.length > 0 && (
        <div>
          <h2 className="mb-3 font-bold text-on-surface text-sm uppercase tracking-wide">
            {t("reports.byRepairType")}
          </h2>
          <div className="rounded-xl bg-surface-container-low p-4">
            <StackedBar
              rows={byRepairType.map((r) => ({
                label: r.repairName,
                total: r.count,
                segments: r.faults.map((f) => ({
                  label: f.faultCategory,
                  value: f.count,
                  color: FAULT_TONES[f.faultCategory],
                })),
              }))}
            />
          </div>
        </div>
      )}

      {canViewShop && byTechnician.length > 0 && (
        <div>
          <h2 className="mb-3 font-bold text-on-surface text-sm uppercase tracking-wide">
            {t("reports.byTechnician")}
          </h2>
          <div className="oos-scrollbar -mx-1 touch-pan-x overflow-x-auto overscroll-x-contain rounded-xl bg-surface-container-low px-1">
            <table className="w-full min-w-[640px] text-left text-sm">
              <thead>
                <tr className="border-outline-variant border-b text-on-surface-variant text-xs uppercase tracking-wide">
                  <th className="px-4 py-3">{t("reports.technician")}</th>
                  <th className="px-4 py-3 text-end">
                    {t("reports.jobsDelivered")}
                  </th>
                  <th className="px-4 py-3 text-end">
                    {t("reports.claimsCount")}
                  </th>
                  <th className="px-4 py-3 text-end">
                    {t("reports.returnRate")}
                  </th>
                  <th className="px-4 py-3 text-end">
                    {t("reports.dominantFault")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {byTechnician.map((tech) => (
                  <tr
                    className="border-outline-variant/50 border-b last:border-0"
                    key={tech.technicianId}
                  >
                    <td className="px-4 py-3 font-medium text-on-surface">
                      {tech.technicianName}
                    </td>
                    <td className="px-4 py-3 text-end tabular-nums">
                      {tech.jobsDelivered}
                    </td>
                    <td className="px-4 py-3 text-end tabular-nums">
                      {tech.claimsCount}
                    </td>
                    <td className="px-4 py-3 text-end tabular-nums">
                      {formatNumber(tech.returnRate, 1)}%
                    </td>
                    <td className="px-4 py-3 text-on-surface-variant">
                      {tech.dominantFault}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {ttrDistribution.length > 0 && (
        <div>
          <h2 className="mb-3 font-bold text-on-surface text-sm uppercase tracking-wide">
            {t("reports.ttrDistribution")}
          </h2>
          <div className="rounded-xl bg-surface-container-low p-4">
            <Histogram
              bars={ttrDistribution.map((b) => ({
                label: t(TTR_BUCKET_LABELS[b.bucket]),
                count: b.count,
              }))}
            />
          </div>
        </div>
      )}
    </div>
  );
}
