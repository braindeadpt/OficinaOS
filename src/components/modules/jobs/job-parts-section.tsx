import { INACTIVE_STATUSES } from "@shared/constants";
import type { Job, JobPart } from "@shared/types";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Can } from "@/components/modules/can";
import { Icon } from "@/components/ui/icon";
import { useFormatCurrency } from "@/hooks/use-format-currency";
import { useJobsStore } from "@/stores/jobs";
import AddPartDialog from "./add-part-dialog";

interface JobPartsSectionProps {
  job: Job;
  onChanged?: () => void;
}

export default function JobPartsSection({
  job,
  onChanged,
}: JobPartsSectionProps) {
  const { t } = useTranslation();
  const fmt = useFormatCurrency();
  const removePart = useJobsStore((s) => s.removePart);
  const addPart = useJobsStore((s) => s.addPart);
  const [showAddDialog, setShowAddDialog] = useState(false);

  const isTerminal = INACTIVE_STATUSES.includes(
    job.status as (typeof INACTIVE_STATUSES)[number]
  );
  // T6 — faturada: controlos de valores desativados; a correção fiscal é
  // nota de crédito (FX4), nunca edição direta.
  const isInvoiced = Boolean(job.invoiceDocId);
  const isLocked = isTerminal || isInvoiced;

  const handleRemovePart = useCallback(
    async (partId: string, partData: JobPart) => {
      try {
        await removePart(job.id, partId);
        onChanged?.();
        toast(t("job_part_remove_success"), {
          action: {
            label: t("undo"),
            onClick: () => {
              addPart(job.id, {
                partId: partData.partId ?? undefined,
                partName: partData.partName,
                category: partData.category,
                quantity: partData.quantity,
                supplier: partData.supplier ?? undefined,
                unitPrice: Number(partData.unitPrice),
              })
                .then(() => {
                  onChanged?.();
                  toast.success(t("job_part_undone"));
                })
                .catch(() => {
                  toast.error(t("job_part_undo_failed"));
                });
            },
          },
          duration: 5000,
        });
      } catch {
        toast.error(t("job_part_remove_failed"));
      }
    },
    [removePart, addPart, job.id, onChanged, t]
  );

  const parts = job.partsUsed ?? [];

  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <h2 className="font-bold font-headline text-base text-on-surface">
          {t("jobs_parts_title")}
        </h2>
        {isInvoiced && (
          <p className="mb-2 rounded-xl bg-surface-container-high px-3 py-2 text-on-surface-variant text-xs">
            {t("invoiced_lock_notice", {
              number:
                (job as { invoiceNumber?: string | null }).invoiceNumber ?? "",
            })}
          </p>
        )}
        {!isLocked && (
          <button
            className="flex min-h-[44px] items-center gap-1 rounded-lg px-3 font-bold font-label text-primary text-xs uppercase tracking-wider transition-colors hover:bg-surface-container-high"
            onClick={() => setShowAddDialog(true)}
            type="button"
          >
            <Icon className="text-sm" name="add" />
            {t("jobs_parts_add")}
          </button>
        )}
      </div>

      {parts.length === 0 ? (
        <div className="flex flex-col items-center rounded-xl bg-surface-container-low/50 py-8">
          <Icon
            className="mb-2 text-3xl text-on-surface-variant/60"
            name="inventory_2"
          />
          <p className="font-bold font-headline text-on-surface-variant text-sm">
            {t("jobs_parts_empty_title")}
          </p>
          <p className="mt-1 font-body text-on-surface-variant/80 text-xs">
            {t("jobs_parts_empty_desc")}
          </p>
          {!isLocked && (
            <button
              className="mt-3 flex min-h-[44px] items-center gap-1 rounded-lg bg-primary px-3 font-bold font-label text-on-primary text-xs uppercase tracking-wider transition-colors hover:bg-primary-container hover:text-on-primary-container"
              onClick={() => setShowAddDialog(true)}
              type="button"
            >
              <Icon className="text-sm" name="add" />
              {t("jobs_parts_add")}
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {parts.map((part) => (
            <div
              className="flex items-center justify-between rounded-lg bg-surface-container-low px-3 py-2"
              key={part.id}
            >
              <div className="min-w-0 flex-1">
                <p className="font-body font-medium text-on-surface text-sm">
                  {part.partName}
                </p>
                <p className="font-label text-on-surface-variant text-xs">
                  {t(`part_category.${part.category}`)}
                  <Can perm={{ parts: ["viewCost"] }}>
                    {" "}
                    · {fmt(Number(part.unitPrice))} × {part.quantity}
                    {part.unitCostAtUse !== null &&
                      part.unitCostAtUse !== undefined && (
                        <>
                          {" "}
                          · {t("part_cost_price")}{" "}
                          {fmt(Number(part.unitCostAtUse))}
                        </>
                      )}
                  </Can>
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Can perm={{ parts: ["viewCost"] }}>
                  <span className="font-bold font-headline text-on-surface text-xs">
                    {fmt(Number(part.totalCost))}
                  </span>
                </Can>
                {!isLocked && (
                  <RemovePartButton
                    onRemove={() => handleRemovePart(part.id, part)}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <AddPartDialog
        jobId={job.id}
        onAdded={() => {
          setShowAddDialog(false);
          onChanged?.();
        }}
        onClose={() => setShowAddDialog(false)}
        open={showAddDialog}
      />
    </div>
  );
}

function RemovePartButton({ onRemove }: { onRemove: () => void }) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);

  if (confirming) {
    return (
      <div className="flex flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-1">
        <span className="font-label text-[10px] text-error">
          {t("confirm_remove")}
        </span>
        <button
          className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg bg-error text-on-error transition-colors hover:bg-on-error hover:text-error"
          onClick={() => {
            onRemove();
            setConfirming(false);
          }}
          title={t("confirm")}
          type="button"
        >
          <Icon className="text-sm" name="check" />
        </button>
        <button
          className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-on-surface-variant transition-colors hover:bg-surface-container-high"
          onClick={() => setConfirming(false)}
          title={t("cancel")}
          type="button"
        >
          <Icon className="text-sm" name="close" />
        </button>
      </div>
    );
  }

  return (
    <button
      className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-on-surface-variant transition-colors hover:bg-error-container hover:text-on-error-container"
      onClick={() => setConfirming(true)}
      title={t("jobs_parts_remove")}
      type="button"
    >
      <Icon className="text-sm" name="close" />
    </button>
  );
}
