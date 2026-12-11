import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useFormatCurrency } from "@/hooks/use-format-currency";
import { useModalEffects } from "@/hooks/use-modal-effects";
import {
  createJobCreditNote,
  createSaleCreditNote,
  fetchCreditNotesOfDocument,
  fetchInvoiceDocument,
} from "@/lib/api-invoicing";

interface DialogLine {
  credited: number;
  description: string;
  lineIndex: number;
  quantity: number;
  selected: boolean;
  toCredit: number;
  unitPriceNet: number;
}

interface CreditNoteDialogProps {
  docId: string;
  docType: "FR" | "FS" | "FT";
  entityId: string;
  entityKind: "job" | "sale";
  onChanged: () => void;
  onClose: () => void;
  open: boolean;
}

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Diálogo de emissão de nota de crédito — seleção de linhas do documento
 * original com as quantidades a devolver. Nenhum valor fiscal é decidido
 * aqui: as linhas e o já creditado leem-se do serviço de faturação através
 * da Cloud e é a Cloud que calcula e emite o documento. */
export default function CreditNoteDialog({
  docId,
  docType,
  entityId,
  entityKind,
  onChanged,
  onClose,
  open,
}: CreditNoteDialogProps) {
  const { t } = useTranslation();
  const fmt = useFormatCurrency();
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalEffects(open, onClose, dialogRef);

  const [lines, setLines] = useState<DialogLine[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [reason, setReason] = useState("");
  const [returnStock, setReturnStock] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      const [document, credited] = await Promise.all([
        fetchInvoiceDocument(docType, docId),
        fetchCreditNotesOfDocument(docType, docId),
      ]);
      const creditedByLine = new Map(
        credited.map((row) => [row.lineIndex, num(row.quantity)])
      );
      const rows = (document.lines ?? []).map((line, lineIndex) => {
        const quantity = num(line.quantity);
        const already = creditedByLine.get(lineIndex) ?? 0;
        const remaining = Math.max(0, quantity - already);
        return {
          credited: already,
          description: line.description ?? line.itemCode ?? "—",
          lineIndex,
          quantity,
          selected: remaining > 0,
          toCredit: remaining,
          unitPriceNet: num(line.unitPriceNet),
        };
      });
      setLines(rows);
    } catch {
      setLines(null);
      setLoadError(true);
    }
  }, [docId, docType]);

  useEffect(() => {
    if (open) {
      setLines(null);
      setReason("");
      setReturnStock(true);
      load();
    }
  }, [open, load]);

  const selection = useMemo(
    () =>
      (lines ?? [])
        .filter((line) => line.selected && line.toCredit > 0)
        .map((line) => ({
          lineIndex: line.lineIndex,
          quantity: line.toCredit,
        })),
    [lines]
  );

  const estimate = useMemo(
    () =>
      (lines ?? []).reduce(
        (sum, line) =>
          line.selected ? sum + line.unitPriceNet * line.toCredit : sum,
        0
      ),
    [lines]
  );

  const canSubmit =
    selection.length > 0 && reason.trim().length > 0 && !busy && !loadError;

  const updateLine = (lineIndex: number, patch: Partial<DialogLine>) => {
    setLines((current) =>
      (current ?? []).map((line) =>
        line.lineIndex === lineIndex ? { ...line, ...patch } : line
      )
    );
  };

  const submit = useCallback(async () => {
    if (!canSubmit) {
      return;
    }
    setBusy(true);
    try {
      const input = {
        lines: selection,
        reason: reason.trim(),
        returnStock,
      };
      const note =
        entityKind === "sale"
          ? await createSaleCreditNote(entityId, input)
          : await createJobCreditNote(entityId, input);
      if (note.status === "issued" && note.creditDocNumber) {
        toast.success(
          t("credit_note.issued", { number: note.creditDocNumber })
        );
      } else if (note.status === "issuing") {
        toast.warning(t("credit_note.issuing_unknown"), {
          duration: Number.POSITIVE_INFINITY,
        });
      } else {
        toast.error(t("credit_note.issue_failed_effects"));
      }
      onChanged();
      onClose();
    } catch (err) {
      const fields = (err as { details?: { fields?: { message?: string }[] } })
        ?.details?.fields;
      const message = fields?.find((field) => field?.message)?.message;
      toast.error(message ?? t("credit_note.issue_failed"));
    } finally {
      setBusy(false);
    }
  }, [
    canSubmit,
    entityId,
    entityKind,
    onChanged,
    onClose,
    reason,
    returnStock,
    selection,
    t,
  ]);

  if (!open) {
    return null;
  }

  return (
    <div
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center px-4"
      role="dialog"
    >
      <button
        aria-label={t("close_modal")}
        className="pointer-events-none absolute inset-0 bg-overlay"
        onClick={onClose}
        tabIndex={-1}
        type="button"
      />
      <div
        className="modal-surface pointer-events-auto relative z-10 flex max-h-[85vh] w-full max-w-lg flex-col rounded-xl bg-surface-container-lowest p-6 shadow-2xl"
        ref={dialogRef}
      >
        <h2 className="font-bold font-headline text-lg text-on-surface">
          {t("credit_note.dialog_title")}
        </h2>
        <p className="mt-1 text-on-surface-variant text-sm">
          {t("credit_note.dialog_subtitle")}
        </p>

        <div className="mt-4 min-h-0 flex-1 overflow-y-auto">
          {loadError && (
            <div className="rounded-xl bg-error-container px-4 py-3 text-on-error-container text-sm">
              {t("credit_note.load_failed")}
              <button
                className="ml-2 font-bold underline"
                onClick={() => load()}
                type="button"
              >
                {t("retry")}
              </button>
            </div>
          )}

          {!loadError && lines === null && (
            <div className="flex items-center justify-center py-10">
              <Icon
                className="animate-spin text-primary"
                name="progress_activity"
              />
            </div>
          )}

          {lines?.map((line) => {
            const remaining = Math.max(0, line.quantity - line.credited);
            return (
              <div
                className="mt-2 rounded-xl border border-outline-variant px-4 py-3"
                key={line.lineIndex}
              >
                <div className="flex items-start gap-3">
                  <input
                    aria-label={line.description}
                    checked={line.selected}
                    className="mt-1 h-4 w-4 accent-primary"
                    disabled={remaining === 0}
                    onChange={(event) =>
                      updateLine(line.lineIndex, {
                        selected: event.target.checked,
                      })
                    }
                    type="checkbox"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-on-surface text-sm">
                      {line.description}
                    </p>
                    <p className="text-on-surface-variant text-xs">
                      {t("credit_note.line_quantities", {
                        credited: line.credited,
                        quantity: line.quantity,
                      })}
                    </p>
                  </div>
                  {line.selected && (
                    <input
                      aria-label={t("credit_note.quantity_label")}
                      className="min-h-[36px] w-16 rounded-lg border border-outline-variant bg-surface-container-lowest px-2 text-center text-on-surface text-sm"
                      max={remaining}
                      min={1}
                      onChange={(event) => {
                        const next = Math.max(
                          1,
                          Math.min(
                            remaining,
                            Math.floor(num(event.target.value)) || 1
                          )
                        );
                        updateLine(line.lineIndex, { toCredit: next });
                      }}
                      type="number"
                      value={line.toCredit}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-4">
          <label
            className="font-label text-on-surface-variant text-xs uppercase"
            htmlFor="cn-reason"
          >
            {t("credit_note.reason_label")}
          </label>
          <input
            className="mt-1 min-h-[44px] w-full rounded-lg border border-outline-variant bg-surface-container-lowest px-3 text-on-surface text-sm"
            id="cn-reason"
            maxLength={200}
            onChange={(event) => setReason(event.target.value)}
            placeholder={t("credit_note.reason_placeholder")}
            value={reason}
          />
        </div>

        <label className="mt-3 flex min-h-[44px] cursor-pointer items-center gap-3">
          <input
            checked={returnStock}
            className="h-4 w-4 accent-primary"
            onChange={(event) => setReturnStock(event.target.checked)}
            type="checkbox"
          />
          <span className="text-on-surface text-sm">
            {t("credit_note.return_stock")}
          </span>
        </label>

        <div className="mt-2 flex items-baseline justify-between rounded-xl bg-surface-container-high px-4 py-3">
          <span className="font-label text-on-surface-variant text-xs uppercase">
            {t("credit_note.estimated_net")}
          </span>
          <span className="font-bold text-on-surface">{fmt(estimate)}</span>
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={onClose} type="button" variant="ghost">
            {t("cancel")}
          </Button>
          <Button
            disabled={!canSubmit}
            onClick={() => submit()}
            type="button"
          >
            {busy ? t("credit_note.issuing") : t("credit_note.confirm")}
          </Button>
        </div>
      </div>
    </div>
  );
}
