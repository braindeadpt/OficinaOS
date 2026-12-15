import { PAYMENT_METHODS } from "@shared/constants";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { useCan } from "@/hooks/use-can";
import { useFormatCurrency } from "@/hooks/use-format-currency";
import { useModalEffects } from "@/hooks/use-modal-effects";
import {
  createJobCreditNote,
  createSaleCreditNote,
  fetchCreditNotesOfDocument,
  fetchInvoiceDocument,
} from "@/lib/api-invoicing";
import { invoicingConfigStaleErrorMessage } from "@/lib/invoicing-config-stale";

interface DialogLine {
  credited: number;
  description: string;
  lineIndex: number;
  quantity: number;
  selected: boolean;
  taxRateValue: number;
  toCredit: number;
  unitPriceNet: number;
}

interface PaymentLike {
  amount: number | string | { toString(): string };
  method: string;
}

interface CreditNoteDialogProps {
  creditedTotalCents?: number;
  depositAmount?: number | string;
  docId: string;
  docType: "FR" | "FS" | "FT";
  entityId: string;
  entityKind: "job" | "sale";
  onChanged: () => void;
  onClose: () => void;
  open: boolean;
  payments?: PaymentLike[];
}

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Agregado fiscal do documento, ou null quando ausente ou inválido — um
 * total em branco ou de tipo errado não é zero; sem agregados fiáveis a
 * pré-visualização monetária esconde-se, como o servidor falha fechado. */
function aggregateOrNull(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "number" && typeof value !== "string") {
    return null;
  }
  if (typeof value === "string" && value.trim().length === 0) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function cents(value: number): number {
  return Math.round(value * 100);
}

function grossCents(
  line: Pick<DialogLine, "taxRateValue" | "unitPriceNet">,
  quantity: number
): number {
  return line.unitPriceNet * quantity * (1 + line.taxRateValue / 100) * 100;
}

/** Diálogo de emissão de nota de crédito — seleção de linhas do documento
 * original com as quantidades a devolver. Nenhum valor fiscal é decidido
 * aqui: as linhas e o já creditado leem-se do serviço de faturação através
 * da Cloud e é a Cloud que calcula e emite o documento. */
export default function CreditNoteDialog({
  creditedTotalCents = 0,
  depositAmount = 0,
  docId,
  docType,
  entityId,
  entityKind,
  onChanged,
  onClose,
  open,
  payments = [],
}: CreditNoteDialogProps) {
  const { t } = useTranslation();
  const fmt = useFormatCurrency();
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalEffects(open, onClose, dialogRef);
  const canManageStock = useCan({ parts: ["manageCatalog"] });

  const [lines, setLines] = useState<DialogLine[] | null>(null);
  const [documentGrossCents, setDocumentGrossCents] = useState<number | null>(
    null
  );
  const [loadError, setLoadError] = useState(false);
  const [reason, setReason] = useState("");
  const [returnStock, setReturnStock] = useState(true);
  const [refundMethod, setRefundMethod] = useState("");
  const [busy, setBusy] = useState(false);

  const paymentTotals = useMemo(() => {
    const totals = new Map<string, number>();
    // Totais líquidos por método — reembolsos anteriores (linhas negativas)
    // abatem ao que cada método ainda tem em caixa, como no servidor.
    for (const payment of payments) {
      const amountCents = cents(num(payment.amount));
      totals.set(
        payment.method,
        (totals.get(payment.method) ?? 0) + amountCents
      );
    }
    return [...totals.entries()]
      .map(([method, amountCents]) => ({ amountCents, method }))
      .sort(
        (a, b) =>
          b.amountCents - a.amountCents || a.method.localeCompare(b.method)
      );
  }, [payments]);
  const predominantMethod = paymentTotals[0]?.method ?? "";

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
          taxRateValue: num(line.taxRateValue),
          toCredit: remaining,
          unitPriceNet: num(line.unitPriceNet),
        };
      });
      const netTotal = aggregateOrNull(document.netTotal);
      const taxTotal = aggregateOrNull(document.taxTotal);
      setDocumentGrossCents(
        netTotal === null || taxTotal === null
          ? null
          : cents(netTotal + taxTotal)
      );
      setLines(rows);
    } catch {
      setLines(null);
      setDocumentGrossCents(null);
      setLoadError(true);
    }
  }, [docId, docType]);

  useEffect(() => {
    if (open) {
      setLines(null);
      setReason("");
      setReturnStock(canManageStock);
      setRefundMethod(predominantMethod);
      load();
    }
  }, [open, load, canManageStock, predominantMethod]);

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

  const estimateCents = useMemo(() => {
    const rows = lines ?? [];
    const selectedGross = rows.reduce(
      (sum, line) =>
        line.selected ? sum + grossCents(line, line.toCredit) : sum,
      0
    );
    const fullDocumentGross = rows.reduce(
      (sum, line) => sum + grossCents(line, line.quantity),
      0
    );
    const discountRatio =
      documentGrossCents !== null &&
      fullDocumentGross > 0 &&
      documentGrossCents >= 0
        ? documentGrossCents / fullDocumentGross
        : 1;
    return Math.round(selectedGross * discountRatio);
  }, [documentGrossCents, lines]);

  const paidCents =
    cents(num(depositAmount)) +
    payments.reduce((sum, payment) => sum + cents(num(payment.amount)), 0);
  const collectibleAfterCents = Math.max(
    0,
    (documentGrossCents ?? 0) - creditedTotalCents - estimateCents
  );
  const refundPreviewCents = Math.max(
    0,
    Math.min(estimateCents, paidCents - collectibleAfterCents)
  );
  const balanceAfterCents = Math.max(
    0,
    collectibleAfterCents - (paidCents - refundPreviewCents)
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
        returnStock: returnStock && canManageStock,
        ...(refundMethod ? { refundMethod } : {}),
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
      const configStaleMessage = invoicingConfigStaleErrorMessage(err, t);
      if (configStaleMessage) {
        toast.error(configStaleMessage, {
          action: {
            label: t("invoicing.config_stale_open_settings"),
            onClick: () => window.location.assign("/settings?tab=cloud"),
          },
          classNames: { toast: "oos-toast-config-stale" },
          duration: Number.POSITIVE_INFINITY,
        });
      } else {
        const fields = (
          err as { details?: { fields?: { message?: string }[] } }
        )?.details?.fields;
        const message = fields?.find((field) => field?.message)?.message;
        toast.error(message ?? t("credit_note.issue_failed"));
      }
    } finally {
      setBusy(false);
    }
  }, [
    canManageStock,
    canSubmit,
    entityId,
    entityKind,
    onChanged,
    onClose,
    reason,
    refundMethod,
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
                  <Checkbox
                    aria-label={line.description}
                    checked={line.selected}
                    disabled={remaining === 0}
                    onChange={(event) =>
                      updateLine(line.lineIndex, {
                        selected: event.target.checked,
                      })
                    }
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
                    <Input
                      aria-label={t("credit_note.quantity_label")}
                      className="w-16 text-center"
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
          <Field label={t("credit_note.reason_label")}>
            <Input
              maxLength={200}
              onChange={(event) => setReason(event.target.value)}
              placeholder={t("credit_note.reason_placeholder")}
              value={reason}
            />
          </Field>
        </div>

        {paymentTotals.length > 1 && (
          <div className="mt-3">
            <Field label={t("credit_note.refund_method")}>
              <Select
                onChange={(event) => setRefundMethod(event.target.value)}
                value={refundMethod}
              >
                {paymentTotals.map(({ method }) => (
                  <option key={method} value={method}>
                    {(PAYMENT_METHODS as string[]).includes(method)
                      ? t(`payment_method.${method}`)
                      : method}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        )}

        <div className="mt-3">
          <Field horizontal label={t("credit_note.return_stock")}>
            <Checkbox
              checked={returnStock && canManageStock}
              disabled={!canManageStock}
              onChange={(event) => setReturnStock(event.target.checked)}
            />
          </Field>
          {!canManageStock && (
            <p className="mt-1 text-on-surface-variant text-xs">
              {t("credit_note.return_stock_no_permission")}
            </p>
          )}
        </div>

        <div className="mt-2 rounded-xl bg-surface-container-high px-4 py-3">
          <div className="flex items-baseline justify-between">
            <span className="font-label text-on-surface-variant text-xs uppercase">
              {t("credit_note.estimated_total")}
            </span>
            <span className="font-bold text-on-surface">
              {fmt(estimateCents / 100)}
            </span>
          </div>
          {selection.length > 0 && documentGrossCents !== null && (
            <p className="mt-1 text-on-surface-variant text-sm">
              {refundPreviewCents > 0
                ? t("credit_note.refund_preview", {
                    amount: fmt(refundPreviewCents / 100),
                  })
                : t("credit_note.no_refund_preview", {
                    balance: fmt(balanceAfterCents / 100),
                  })}
            </p>
          )}
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={onClose} type="button" variant="ghost">
            {t("cancel")}
          </Button>
          <Button disabled={!canSubmit} onClick={() => submit()} type="button">
            {busy ? t("credit_note.issuing") : t("credit_note.confirm")}
          </Button>
        </div>
      </div>
    </div>
  );
}
