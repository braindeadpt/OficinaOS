import type { JobMarginDetails } from "@shared/types/margin";
import { useTranslation } from "react-i18next";
import { Can } from "@/components/modules/can";
import { useFormatCurrency } from "@/hooks/use-format-currency";

interface CostSummaryProps {
  balanceDue?: number;
  deposit: number;
  finalCost: number;
  margin?: JobMarginDetails;
  paidTotal?: number;
  partsTotal: number;
  repairsTotal: number;
}

export default function CostSummary({
  deposit,
  finalCost,
  partsTotal,
  repairsTotal,
  margin,
  paidTotal,
  balanceDue,
}: CostSummaryProps) {
  const { t } = useTranslation();
  const fmt = useFormatCurrency();
  let contributionLabel = t("margin_incomplete");
  if (margin?.labor.hours === null) {
    contributionLabel = t("labor_no_time");
  } else if (margin?.labor.status === "missing_hourly_cost") {
    contributionLabel = t("labor_no_hourly_cost");
  } else if (
    margin?.labor.contribution !== null &&
    margin?.labor.contribution !== undefined
  ) {
    contributionLabel = fmt(margin.labor.contribution);
  }
  return (
    <div className="rounded-2xl bg-surface-container p-6">
      <h2 className="mb-5 font-bold font-headline text-base text-on-surface">
        {t("jobs_detail_cost_summary")}
      </h2>
      <div className="space-y-3">
        <Can perm={{ parts: ["viewCost"] }}>
          <div className="flex items-baseline justify-between">
            <span className="font-label text-[11px] text-on-surface-variant uppercase tracking-widest">
              {t("jobs_detail_parts_subtotal")}
            </span>
            <span className="font-body font-medium text-on-surface text-sm">
              {fmt(partsTotal)}
            </span>
          </div>
        </Can>
        <div className="flex items-baseline justify-between">
          <span className="font-label text-[11px] text-on-surface-variant uppercase tracking-widest">
            {t("jobs_detail_repairs_subtotal")}
          </span>
          <span className="font-body font-medium text-on-surface text-sm">
            {fmt(repairsTotal)}
          </span>
        </div>
        {deposit > 0 && (
          <div className="flex items-baseline justify-between">
            <span className="font-label text-[11px] text-on-surface-variant uppercase tracking-widest">
              {t("jobs_detail_deposit")}
            </span>
            <span className="font-body font-medium text-on-surface text-sm">
              -{fmt(deposit)}
            </span>
          </div>
        )}
        <div className="mt-5 pt-3">
          <div className="flex items-baseline justify-between">
            <span className="font-label text-[11px] text-on-surface-variant uppercase tracking-widest">
              {t("jobs_detail_final_cost")}
            </span>
            <span className="font-extrabold font-headline text-2xl text-primary tracking-tight">
              {fmt(finalCost)}
            </span>
          </div>
        </div>
        {paidTotal !== undefined && paidTotal > 0 && (
          <div className="mt-2 flex items-baseline justify-between">
            <span className="font-label text-[11px] text-on-surface-variant uppercase tracking-widest">
              {t("payments.paid_total")}
            </span>
            <span className="font-body font-medium text-primary text-sm">
              -{fmt(paidTotal)}
            </span>
          </div>
        )}
        {balanceDue !== undefined && (
          <div className="mt-2 flex items-baseline justify-between">
            <span className="font-label text-[11px] text-on-surface-variant uppercase tracking-widest">
              {t("payments.balance_due")}
            </span>
            <span
              className={`font-extrabold font-headline text-lg tracking-tight ${
                balanceDue > 0 ? "text-error" : "text-primary"
              }`}
            >
              {fmt(balanceDue)}
            </span>
          </div>
        )}
        {margin !== undefined && (
          <div className="mt-5 space-y-2 pt-3">
            <div className="flex items-baseline justify-between">
              <span className="font-label text-[11px] text-on-surface-variant uppercase tracking-widest">
                {t("jobs_detail_margin")}
              </span>
              {margin.amount === null ? (
                <span className="font-body font-medium text-on-surface-variant text-sm">
                  {margin.incompleteReason === "unknown_document_tax_rate"
                    ? t("margin_unknown_document_tax_rate")
                    : t("margin_incomplete")}
                </span>
              ) : (
                <span
                  className={`font-extrabold font-headline text-lg tracking-tight ${margin.amount >= 0 ? "text-primary" : "text-error"}`}
                >
                  {margin.amount >= 0 ? "+" : ""}
                  {fmt(margin.amount)}
                </span>
              )}
            </div>
            <p className="text-right text-on-surface-variant text-xs">
              {t("margin_coverage", {
                known: margin.coverage.known,
                total: margin.coverage.total,
              })}
            </p>
            <div className="flex items-baseline justify-between">
              <span className="font-label text-[11px] text-on-surface-variant uppercase tracking-widest">
                {t("labor_contribution")}
              </span>
              <span className="font-body font-medium text-on-surface text-sm">
                {contributionLabel}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
