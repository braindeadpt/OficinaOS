import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  listPendingInvoiceSettlements,
  type PendingInvoiceSettlement,
  recheckInvoiceSettlement,
} from "@/lib/api-invoicing";

function settlementKey(item: PendingInvoiceSettlement): string {
  return `${item.entity}:${item.entityId}`;
}

export default function SettingsInvoicingPendingSettlements() {
  const { t } = useTranslation();
  const [items, setItems] = useState<PendingInvoiceSettlement[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());

  const load = useCallback(async () => {
    try {
      setItems(await listPendingInvoiceSettlements());
      setLoadError(false);
    } catch {
      setItems([]);
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    load().catch(() => null);
  }, [load]);

  if (!(items?.length || loadError)) {
    return null;
  }

  const handleRecheck = async (item: PendingInvoiceSettlement) => {
    const key = settlementKey(item);
    setBusyKeys((current) => new Set(current).add(key));
    try {
      const result = await recheckInvoiceSettlement(item.docType, item.docId);
      if (result.settled) {
        setItems((current) =>
          (current ?? []).filter((row) => settlementKey(row) !== key)
        );
        toast.success(t("payments.invoice_settlement_confirmed"));
      } else {
        toast.warning(t("payments.invoice_settlement_still_pending"));
      }
    } catch {
      toast.error(t("payments.invoice_settlement_recheck_failed"));
    } finally {
      setBusyKeys((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  return (
    <section className="rounded-xl border border-outline-variant p-3">
      <h2 className="font-semibold text-on-surface text-sm">
        {t("invoicing.pending_settlements_title")}
      </h2>
      <p className="mt-1 text-on-surface-variant text-xs">
        {t("invoicing.pending_settlements_subtitle")}
      </p>
      {loadError ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-container-lowest px-3 py-2">
          <p className="text-on-surface-variant text-sm">
            {t("invoicing.pending_settlements_load_error")}
          </p>
          <Button onClick={() => load()} size="sm">
            {t("retry")}
          </Button>
        </div>
      ) : (
        <div className="mt-3 space-y-2">
          {items?.map((item) => {
            const key = settlementKey(item);
            return (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-container-lowest px-3 py-2"
                key={key}
              >
                <div className="min-w-0">
                  <p className="truncate font-medium text-on-surface text-sm">
                    {t(
                      item.entity === "job"
                        ? "invoicing.pending_entity_job"
                        : "invoicing.pending_entity_sale"
                    )}{" "}
                    {item.code}
                    {item.number ? ` · ${item.number}` : ""}
                  </p>
                  {item.customerName && (
                    <p className="truncate text-on-surface-variant text-xs">
                      {item.customerName}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {item.entity === "job" && (
                    <Link
                      className="font-medium text-primary text-sm underline"
                      to={`/jobs/${item.entityId}`}
                    >
                      {t("invoicing.pending_open_job")}
                    </Link>
                  )}
                  <Button
                    disabled={busyKeys.has(key)}
                    loading={busyKeys.has(key)}
                    onClick={() => handleRecheck(item)}
                    size="sm"
                  >
                    {item.outcomeUnknown
                      ? t("payments.invoice_settlement_recheck_only")
                      : t("payments.invoice_settlement_recheck")}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
