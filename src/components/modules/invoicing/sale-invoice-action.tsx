import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useCan } from "@/hooks/use-can";
import {
  type ApiError,
  isInvoicingCustomerSyncError,
  isResponselessRequestError,
} from "@/lib/api";
import {
  type IssuedInvoice,
  issueSaleInvoice,
  recheckInvoiceSettlement,
} from "@/lib/api-invoicing";
import { invoicingConfigStaleErrorMessage } from "@/lib/invoicing-config-stale";

interface SaleInvoiceActionProps {
  onChanged: () => void;
  onOutcomeUnknown?: () => void;
  outcomeUnknown?: boolean;
  saleId: string;
  size?: "sm" | "md";
}

function errorCode(err: unknown): string | undefined {
  return (
    (err as { response?: { data?: { code?: string } } })?.response?.data
      ?.code ?? (err as { code?: string })?.code
  );
}

/** Ação durável de emissão/recuperação duma venda POS. Em estado incógnito
 * o botão é «verificar»: o servidor entra pelo caminho de recuperação pela
 * referência/chave e nunca cria um segundo documento às cegas. */
export default function SaleInvoiceAction({
  onChanged,
  onOutcomeUnknown,
  outcomeUnknown = false,
  saleId,
  size = "sm",
}: SaleInvoiceActionProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [localOutcomeUnknown, setLocalOutcomeUnknown] =
    useState(outcomeUnknown);
  const canRecheckSettlement = useCan({ payments: ["create"] });

  useEffect(() => {
    setLocalOutcomeUnknown(outcomeUnknown);
  }, [outcomeUnknown]);

  const showSettlementWarning = (issued: IssuedInvoice) => {
    if (issued.settled !== false) {
      return;
    }
    const recheckAction = canRecheckSettlement
      ? {
          action: {
            label: t("payments.invoice_settlement_recheck"),
            onClick: (event: { preventDefault: () => void }) => {
              event.preventDefault();
              recheckInvoiceSettlement(issued.docType, issued.docId)
                .then((result) => {
                  if (result.settled) {
                    toast.success(t("payments.invoice_settlement_confirmed"));
                  } else {
                    toast.warning(
                      t("payments.invoice_settlement_still_pending")
                    );
                  }
                })
                .catch(() => {
                  toast.error(t("payments.invoice_settlement_recheck_failed"));
                });
            },
          },
        }
      : {};
    toast.warning(
      canRecheckSettlement
        ? t("pos.invoice_settle_failed")
        : t("pos.invoice_settle_failed_handoff"),
      {
        ...recheckAction,
        duration: Number.POSITIVE_INFINITY,
      }
    );
  };

  const handleIssueError = (err: unknown) => {
    const code = errorCode(err);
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
      return;
    }
    if (
      code === "INVOICING_OUTCOME_UNKNOWN" ||
      isResponselessRequestError(err)
    ) {
      setLocalOutcomeUnknown(true);
      onOutcomeUnknown?.();
      toast.error(t("errors.invoice_outcome_unknown"), {
        duration: Number.POSITIVE_INFINITY,
      });
      return;
    }
    if (code === "ALREADY_INVOICED") {
      toast.error(t("pos.invoice_already"));
      onChanged();
      return;
    }
    if (isInvoicingCustomerSyncError(err)) {
      toast.error(t("errors.invoice_customer_sync_failed"), {
        duration: Number.POSITIVE_INFINITY,
      });
      return;
    }
    const apiErr = err as ApiError;
    toast.error(apiErr.message ?? t("pos.invoice_failed"));
  };

  const handleIssue = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      const issued = await issueSaleInvoice(saleId);
      toast.success(t("pos.invoice_issued", { number: issued.number ?? "—" }));
      showSettlementWarning(issued);
      onChanged();
    } catch (err: unknown) {
      handleIssueError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button
      loading={busy}
      onClick={handleIssue}
      size={size}
      variant={localOutcomeUnknown ? "secondary" : "primary"}
    >
      {busy
        ? t(
            localOutcomeUnknown
              ? "sales.verifying_invoice"
              : "sales.issuing_invoice"
          )
        : t(
            localOutcomeUnknown ? "sales.verify_invoice" : "sales.issue_invoice"
          )}
    </Button>
  );
}
