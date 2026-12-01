import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { useCan } from "@/hooks/use-can";
import { useModalEffects } from "@/hooks/use-modal-effects";
import { getErrorMessage } from "@/lib/api";
import {
  deleteTradeInDocument,
  fetchTradeInDocuments,
  type TradeIn,
  type TradeInDocumentMeta,
  uploadTradeInDocument,
} from "@/lib/api-trade-ins";

export default function TradeInDocumentsModal({
  onClose,
  tradeIn,
}: {
  onClose: () => void;
  tradeIn: TradeIn;
}) {
  const { t } = useTranslation();
  const canView = useCan({ tradeins: ["viewDocuments"] });
  const canViewPersonal = useCan({ tradeins: ["viewPersonal"] });
  const ref = useRef<HTMLDivElement>(null);
  const idFileRef = useRef<HTMLInputElement>(null);
  const invoiceFileRef = useRef<HTMLInputElement>(null);
  const [documents, setDocuments] = useState<TradeInDocumentMeta[]>([]);
  const [busy, setBusy] = useState(false);
  useModalEffects(true, onClose, ref);

  const load = useCallback(async () => {
    try {
      setDocuments(await fetchTradeInDocuments(tradeIn.id));
    } catch {
      setDocuments([]);
    }
  }, [tradeIn.id]);

  useEffect(() => {
    load();
  }, [load]);

  async function upload(
    file: File | undefined,
    kind: TradeInDocumentMeta["kind"]
  ) {
    if (!file) {
      return;
    }
    setBusy(true);
    try {
      await uploadTradeInDocument(tradeIn.id, file, kind);
      toast.success(t("tradeins.document_uploaded"));
      await load();
    } catch (err) {
      toast.error(getErrorMessage(err, t("tradeins.document_upload_failed")));
    } finally {
      setBusy(false);
    }
  }

  async function remove(documentId: string) {
    setBusy(true);
    try {
      await deleteTradeInDocument(tradeIn.id, documentId);
      toast.success(t("tradeins.document_deleted"));
      await load();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        aria-label={t("close")}
        className="absolute inset-0 bg-overlay"
        onClick={onClose}
        type="button"
      />
      <div
        className="relative z-10 w-full max-w-xl rounded-2xl bg-surface-container-lowest p-5 shadow-2xl"
        ref={ref}
      >
        <h2 className="font-bold font-headline text-lg text-on-surface">
          {t("tradeins.documents")} — {tradeIn.code}
        </h2>
        <section className="mt-4 rounded-xl bg-surface-container-low p-3">
          <h3 className="font-medium text-on-surface text-sm">
            {t("tradeins.seller_data")}
          </h3>
          {canViewPersonal ? (
            <dl className="mt-2 space-y-1 text-on-surface-variant text-sm">
              <div>
                {t("tradeins.seller_id")}: {tradeIn.sellerIdType ?? "-"}{" "}
                {tradeIn.sellerIdNumber ?? ""}
              </div>
              <div>{tradeIn.sellerAddress ?? "-"}</div>
            </dl>
          ) : (
            <p className="mt-2 text-on-surface-variant text-sm">
              {t("tradeins.seller_data_no_permission")}
            </p>
          )}
        </section>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button
            disabled={busy}
            icon="upload"
            onClick={() => idFileRef.current?.click()}
          >
            {t("tradeins.document_id_copy")}
          </Button>
          <Button
            disabled={busy}
            icon="upload"
            onClick={() => invoiceFileRef.current?.click()}
            variant="secondary"
          >
            {t("tradeins.document_invoice_copy")}
          </Button>
          <Input
            accept="application/pdf,image/jpeg,image/png,image/webp"
            className="hidden"
            onChange={(e) => {
              upload(e.target.files?.[0], "ID_DOCUMENT");
              e.target.value = "";
            }}
            ref={idFileRef}
            type="file"
          />
          <Input
            accept="application/pdf,image/jpeg,image/png,image/webp"
            className="hidden"
            onChange={(e) => {
              upload(e.target.files?.[0], "ORIGINAL_INVOICE");
              e.target.value = "";
            }}
            ref={invoiceFileRef}
            type="file"
          />
        </div>
        <ul className="mt-4 space-y-2">
          {documents.map((doc) => (
            <li
              className="flex items-center gap-3 rounded-xl bg-surface-container-low p-3"
              key={doc.id}
            >
              <Icon name="description" size="sm" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-on-surface text-sm">
                  {doc.fileName}
                </p>
                <p className="text-on-surface-variant text-xs">
                  {doc.kind === "ID_DOCUMENT"
                    ? t("tradeins.document_id_copy")
                    : t("tradeins.document_invoice_copy")}
                </p>
              </div>
              {canView && (
                <>
                  <button
                    className="rounded-lg p-2 text-primary hover:bg-surface-container"
                    onClick={() =>
                      window.open(
                        `/api/trade-ins/${tradeIn.id}/documents/${doc.id}/content`,
                        "_blank"
                      )
                    }
                    type="button"
                  >
                    <Icon name="visibility" size="sm" />
                  </button>
                  <button
                    className="rounded-lg p-2 text-error hover:bg-surface-container"
                    disabled={busy}
                    onClick={() => remove(doc.id)}
                    type="button"
                  >
                    <Icon name="delete" size="sm" />
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
