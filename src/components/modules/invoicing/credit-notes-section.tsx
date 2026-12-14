import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import CreditNoteDialog from "@/components/modules/invoicing/credit-note-dialog";
import { Icon } from "@/components/ui/icon";
import { useCan } from "@/hooks/use-can";
import { useFormatCurrency } from "@/hooks/use-format-currency";
import {
  type CreditNote,
  listJobCreditNotes,
  listSaleCreditNotes,
  openInvoicePdf,
} from "@/lib/api-invoicing";
import { openPdfBlankWindow } from "@/lib/open-pdf";

interface PaymentLike {
  amount: number | string | { toString(): string };
  method: string;
}

interface CreditNotesSectionProps {
  depositAmount?: number | string;
  docId: string;
  docType: "FR" | "FS" | "FT";
  entityId: string;
  entityKind: "job" | "sale";
  onChanged: () => void;
  payments: PaymentLike[];
  refreshKey?: number;
}

/** Secção «Notas de crédito» — lista as emitidas/devoluções do documento
 * fiscal e oferece a ação «Devolver / corrigir». Toda a decisão fiscal
 * acontece na Cloud; aqui só se escolhe o que devolver e se vê o estado. */
function statusIcon(status: CreditNote["status"]) {
  if (status === "issued") {
    return "receipt_long";
  }
  if (status === "issuing") {
    return "sync";
  }
  return "error";
}

export default function CreditNotesSection({
  depositAmount = 0,
  docId,
  docType,
  entityId,
  entityKind,
  onChanged,
  payments,
  refreshKey,
}: CreditNotesSectionProps) {
  const { t } = useTranslation();
  const fmt = useFormatCurrency();
  const [notes, setNotes] = useState<CreditNote[] | null>(null);
  const [showDialog, setShowDialog] = useState(false);
  const canCreatePayments = useCan({ payments: ["create"] });

  const load = useCallback(async () => {
    try {
      const items =
        entityKind === "sale"
          ? await listSaleCreditNotes(entityId)
          : await listJobCreditNotes(entityId);
      setNotes(items);
    } catch {
      setNotes([]);
    }
  }, [entityId, entityKind]);

  useEffect(() => {
    if ((refreshKey ?? 0) >= 0) {
      load();
    }
  }, [load, refreshKey]);

  const openPdf = useCallback(
    (creditDocId: string) => {
      const target = openPdfBlankWindow();
      openInvoicePdf("NC", creditDocId, target)
        .then((result) => {
          if (!result.opened && target && !target.closed) {
            target.close();
          }
        })
        .catch(() => {
          if (target && !target.closed) {
            target.close();
          }
          toast.error(t("credit_note.pdf_failed"));
        });
    },
    [t]
  );

  const statusLabel = (status: CreditNote["status"]) => {
    if (status === "issued") {
      return t("credit_note.status_issued");
    }
    if (status === "issuing") {
      return t("credit_note.status_issuing");
    }
    return t("credit_note.status_failed");
  };

  return (
    <div className="mt-4">
      <div className="flex items-center justify-between">
        <h3 className="font-bold font-headline text-on-surface text-sm">
          {t("credit_note.section_title")}
        </h3>
        {canCreatePayments && (
          <button
            className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-primary/30 bg-primary-container/40 px-3 font-bold text-primary text-xs transition-colors hover:bg-primary-container/60"
            onClick={() => setShowDialog(true)}
            type="button"
          >
            <Icon className="text-[16px]" name="assignment_return" />
            {t("credit_note.action")}
          </button>
        )}
      </div>

      {notes && notes.length > 0 && (
        <ul className="mt-2 divide-y divide-outline-variant">
          {notes.map((note) => (
            <li className="flex items-center gap-3 py-2.5" key={note.id}>
              <Icon
                className={`text-[18px] ${note.status === "failed" ? "text-error" : "text-on-surface-variant"}`}
                name={statusIcon(note.status)}
              />
              <div className="min-w-0 flex-1">
                <p className="font-body font-semibold text-on-surface text-sm">
                  {note.creditDocNumber ?? note.reference} ·{" "}
                  {fmt(note.creditTotalCents / 100)}
                </p>
                <p className="truncate font-label text-on-surface-variant text-xs">
                  {statusLabel(note.status)} · {note.reason}
                </p>
              </div>
              {note.creditDocId && canCreatePayments && (
                <button
                  aria-label={t("credit_note.open_pdf")}
                  className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-primary transition-colors hover:bg-primary/10"
                  onClick={() => openPdf(note.creditDocId as string)}
                  type="button"
                >
                  <Icon className="text-[18px]" name="picture_as_pdf" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {notes && notes.length === 0 && (
        <p className="mt-2 font-body text-on-surface-variant text-sm">
          {t("credit_note.empty")}
        </p>
      )}

      <CreditNoteDialog
        creditedTotalCents={(notes ?? []).reduce(
          (sum, note) =>
            // Só notas confirmadas abatem ao collectible — notas falhadas ou
            // pendentes com totais legacy não entram na pré-visualização,
            // tal como não entram no saldo (confirmedCreditedCents).
            note.status === "issued" ? sum + note.creditTotalCents : sum,
          0
        )}
        depositAmount={depositAmount}
        docId={docId}
        docType={docType}
        entityId={entityId}
        entityKind={entityKind}
        onChanged={() => {
          load();
          onChanged();
        }}
        onClose={() => setShowDialog(false)}
        open={showDialog}
        payments={payments}
      />
    </div>
  );
}
