import { PAYMENT_METHODS, type PaymentMethodType } from "@shared/constants";
import type { MarginDetails } from "@shared/types/margin";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { toast } from "sonner";
import { Can } from "@/components/modules/can";
import CreditNotesSection from "@/components/modules/invoicing/credit-notes-section";
import RestockHint from "@/components/pos/restock-hint";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { CardSkeleton } from "@/components/ui/skeleton";
import { useCan } from "@/hooks/use-can";
import { useDebounce } from "@/hooks/use-debounce";
import { useFormatCurrency } from "@/hooks/use-format-currency";
import { useModalEffects } from "@/hooks/use-modal-effects";
import api, {
  type ApiError,
  isInvoicingCustomerSyncError,
  isResponselessRequestError,
} from "@/lib/api";
import {
  fetchInvoicingStatus,
  issueSaleInvoice,
  recheckInvoiceSettlement,
} from "@/lib/api-invoicing";
import { fetchAllPurchasedTradeIns, type TradeIn } from "@/lib/api-trade-ins";
import { invoicingConfigStaleErrorMessage } from "@/lib/invoicing-config-stale";
import { printSaleReceipt, usesThermalPrinter } from "@/lib/print";
import { usePartsCatalogStore } from "@/stores/parts-catalog";
import { useSalesStore } from "@/stores/sales";

let payUid = 0;
function nextPayUid(): string {
  payUid += 1;
  return `pay-${payUid}`;
}

// When a cash customer overpays, the recorded payment is what was applied
// to the sale — the rest leaves the till as change.
function applyCashChange<T extends { amount: number; method: string }>(
  payments: T[],
  changeDue: number
): T[] {
  const paymentsToSend = payments.map((p) => ({ ...p }));
  let excess = changeDue;
  for (let i = paymentsToSend.length - 1; i >= 0 && excess > 0; i--) {
    const p = paymentsToSend[i];
    if (p.method !== "CASH") {
      continue;
    }
    const applied = Math.max(0, p.amount - excess);
    excess = Math.max(0, excess - (p.amount - applied));
    p.amount = Math.round(applied * 100) / 100;
  }
  return paymentsToSend;
}

function positiveResalePrice(value: string | null | undefined): number | null {
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function priceCents(value: number | string | null | undefined): number | null {
  const price = positiveResalePrice(
    value === null || value === undefined ? null : String(value)
  );
  return price === null ? null : Math.round(price * 100);
}

interface CompletedSaleSummary {
  id?: string;
  invoiceDocId?: string | null;
  invoiceDocType?: string | null;
  invoiceNumber?: string | null;
  margin?: MarginDetails;
  payments?: { amount: number | string; method: string }[];
  saleCode: string;
  total: number | string;
}

function SaleCompletedDialog({
  fmt,
  onChanged,
  onClose,
  sale,
  t,
}: {
  fmt: (value: number) => string;
  onChanged: () => void;
  onClose: () => void;
  sale: CompletedSaleSummary;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalEffects(true, onClose, dialogRef);
  const canCredit = useCan({ payments: ["view"] });
  const incompleteMarginLabel =
    sale.margin?.incompleteReason === "unknown_document_tax_rate"
      ? t("margin_unknown_document_tax_rate")
      : t("margin_incomplete");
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
        className="modal-surface pointer-events-auto relative z-10 w-full max-w-sm rounded-xl bg-surface-container-lowest p-6 shadow-2xl"
        ref={dialogRef}
      >
        <h2 className="font-bold font-headline text-lg text-on-surface">
          {t("pos.sale_completed", { code: sale.saleCode })}
        </h2>
        <div className="mt-4 space-y-3">
          <div className="flex items-baseline justify-between">
            <span className="font-label text-on-surface-variant text-xs uppercase">
              {t("pos.total")}
            </span>
            <span className="font-bold text-on-surface">
              {fmt(Number(sale.total))}
            </span>
          </div>
          {sale.margin && (
            <>
              <div className="flex items-baseline justify-between">
                <span className="font-label text-on-surface-variant text-xs uppercase">
                  {t("jobs_detail_margin")}
                </span>
                <span className="font-bold text-on-surface">
                  {sale.margin.amount === null
                    ? incompleteMarginLabel
                    : fmt(sale.margin.amount)}
                </span>
              </div>
              <p className="text-right text-on-surface-variant text-xs">
                {t("margin_coverage", {
                  known: sale.margin.coverage.known,
                  total: sale.margin.coverage.total,
                })}
              </p>
            </>
          )}
        </div>
        {canCredit && sale.id && sale.invoiceDocId && (
          <div className="mt-4 border-outline-variant border-t pt-3">
            <CreditNotesSection
              docId={sale.invoiceDocId}
              docType={sale.invoiceDocType === "FR" ? "FR" : "FS"}
              entityId={sale.id}
              entityKind="sale"
              onChanged={onChanged}
              payments={sale.payments ?? []}
            />
          </div>
        )}
        <div className="mt-5 flex justify-end">
          <Button onClick={onClose} type="button">
            {t("close")}
          </Button>
        </div>
      </div>
    </div>
  );
}

function issueInvoiceToast(
  saleId: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
  canRecheckSettlement: boolean,
  onResolved?: () => void
) {
  const pendingToastId = `sale-invoice-pending-${saleId}`;
  issueSaleInvoice(saleId)
    .then((inv) => {
      toast.dismiss(pendingToastId);
      toast.success(
        t("pos.invoice_issued", { number: inv.number ?? "—" }),
        inv.permalink
          ? {
              action: {
                label: t("pos.invoice_open"),
                onClick: () => window.open(inv.permalink ?? "", "_blank"),
              },
            }
          : undefined
      );
      onResolved?.();
      // A FS finalizada é válida mesmo sem liquidação — mas fica «por
      // pagar» no serviço de faturação até a app confirmar/liquidar.
      if (inv.settled === false) {
        const settlementToastId = toast.warning(
          canRecheckSettlement
            ? t("pos.invoice_settle_failed")
            : t("pos.invoice_settle_failed_handoff"),
          {
            ...(canRecheckSettlement
              ? {
                  action: {
                    label: t("payments.invoice_settlement_recheck"),
                    onClick: (event) => {
                      // Sem preventDefault o Sonner fecha o aviso ao primeiro
                      // clique e a recuperação desaparece se a liquidação
                      // continuar pendente ou o pedido falhar.
                      event.preventDefault();
                      recheckInvoiceSettlement(inv.docType, inv.docId)
                        .then((result) => {
                          if (result.settled) {
                            toast.dismiss(settlementToastId);
                            toast.success(
                              t("payments.invoice_settlement_confirmed")
                            );
                          } else {
                            toast.warning(
                              t("payments.invoice_settlement_still_pending")
                            );
                          }
                        })
                        .catch(() => {
                          toast.error(
                            t("payments.invoice_settlement_recheck_failed")
                          );
                        });
                    },
                  },
                }
              : {}),
            duration: Number.POSITIVE_INFINITY,
          }
        );
      }
    })
    .catch((e: unknown) => {
      const code = (e as ApiError & { code?: string }).code;
      const messages: Record<string, string> = {
        ALREADY_INVOICED: t("pos.invoice_already"),
        INVOICING_OUTCOME_UNKNOWN: t("errors.invoice_outcome_unknown"),
      };
      const configStaleMessage = invoicingConfigStaleErrorMessage(e, t);
      if (configStaleMessage) {
        // Recusa pré-escrita: a venda continua faturável e a correção é nas
        // definições, por isso o aviso fica aberto até o operador agir.
        toast.error(configStaleMessage, {
          action: {
            label: t("invoicing.config_stale_open_settings"),
            onClick: () => window.location.assign("/settings?tab=cloud"),
          },
          classNames: { toast: "oos-toast-config-stale" },
          duration: Number.POSITIVE_INFINITY,
          id: pendingToastId,
        });
        return;
      }
      if (
        code === "INVOICING_OUTCOME_UNKNOWN" ||
        isResponselessRequestError(e)
      ) {
        // Pendência fiscal exige decisão do operador: não pode desaparecer
        // ao fim de cinco segundos como um aviso informativo.
        toast.error(t("pos.invoice_pending"), {
          action: {
            label: t("invoicing.retry_pending"),
            onClick: (event) => {
              // Impede o Sonner de fechar o aviso durante o retry; ele só
              // sai quando a emissão fica resolvida ou por escolha do operador.
              event.preventDefault();
              issueInvoiceToast(saleId, t, canRecheckSettlement, onResolved);
            },
          },
          duration: Number.POSITIVE_INFINITY,
          id: pendingToastId,
        });
        return;
      }
      if (code === "ALREADY_INVOICED") {
        toast.dismiss(pendingToastId);
        onResolved?.();
      }
      if (isInvoicingCustomerSyncError(e)) {
        // Falha definitiva ANTES de criar documento: a tentativa é segura
        // de repetir, mas a venda fica sem fatura se o operador perder o
        // aviso — por isso o erro é persistente e traz ação de retry.
        toast.error(t("errors.invoice_customer_sync_failed"), {
          action: {
            label: t("invoicing.retry_pending"),
            onClick: (event) => {
              event.preventDefault();
              issueInvoiceToast(saleId, t, canRecheckSettlement, onResolved);
            },
          },
          duration: Number.POSITIVE_INFINITY,
          id: pendingToastId,
        });
        return;
      }
      toast.error(messages[code ?? ""] ?? t("pos.invoice_failed"));
    });
}

export default function PosPage() {
  const { t } = useTranslation();
  const fmt = useFormatCurrency();
  const {
    cart,
    cartTotal,
    addCatalogPart,
    addCustomItem,
    addTradeInItem,
    updateQuantity,
    removeLine,
    clearCart,
    checkout,
    isCheckingOut,
  } = useSalesStore();

  const { parts, isLoading, fetchParts } = usePartsCatalogStore();
  const canOverridePrice = useCan({ parts: ["overridePrice"] });
  const canRecheckSettlement = useCan({ payments: ["create"] });

  const [search, setSearch] = useState("");
  const debounced = useDebounce(search, 300);
  const [showCustomForm, setShowCustomForm] = useState(false);
  const [completedSale, setCompletedSale] =
    useState<CompletedSaleSummary | null>(null);
  const [tradeIns, setTradeIns] = useState<TradeIn[]>([]);
  const [tradeInPrices, setTradeInPrices] = useState<Record<string, string>>(
    {}
  );
  const [customName, setCustomName] = useState("");
  const [customPrice, setCustomPrice] = useState("");
  const [customQty, setCustomQty] = useState("1");
  const [showCheckout, setShowCheckout] = useState(false);
  const [payMethod, setPayMethod] = useState<PaymentMethodType>("CASH");
  const [payAmount, setPayAmount] = useState("");
  const [payReference, setPayReference] = useState("");
  const [payments, setPayments] = useState<
    Array<{
      method: PaymentMethodType;
      amount: number;
      reference?: string;
      uid: string;
    }>
  >([]);
  const [invoicingReady, setInvoicingReady] = useState(false);
  const [uninvoicedSalesCount, setUninvoicedSalesCount] = useState(0);
  const customFormRef = useRef<HTMLDivElement>(null);
  const checkoutRef = useRef<HTMLDivElement>(null);
  const latestCheckout = useRef(0);
  const uninvoicedSalesCountRequest = useRef(0);
  const checkoutPendingRef = useRef(false);
  const [checkoutPending, setCheckoutPending] = useState(false);
  const cartRef = useRef<HTMLDivElement>(null);
  const closeCheckout = useCallback(() => {
    latestCheckout.current += 1;
    setShowCheckout(false);
  }, []);
  useModalEffects(
    showCustomForm,
    () => setShowCustomForm(false),
    customFormRef
  );

  useEffect(() => {
    if (!completedSale?.id || completedSale.invoiceDocId) {
      return;
    }
    const saleId = completedSale.id;
    let attempts = 0;
    const timer = setInterval(() => {
      attempts += 1;
      if (attempts > 24) {
        clearInterval(timer);
        return;
      }
      api
        .get(`/sales/${saleId}`)
        .then((detail) => {
          const next = detail.data as CompletedSaleSummary;
          if (next.invoiceDocId) {
            clearInterval(timer);
          }
          setCompletedSale((current) =>
            current?.id === saleId ? next : current
          );
        })
        .catch(() => undefined);
    }, 5000);
    return () => clearInterval(timer);
  }, [completedSale?.id, completedSale?.invoiceDocId]);
  useModalEffects(showCheckout, closeCheckout, checkoutRef);

  const loadTradeIns = useCallback(async (): Promise<TradeIn[] | null> => {
    try {
      const items = await fetchAllPurchasedTradeIns();
      setTradeIns(items);
      return items;
    } catch {
      setTradeIns([]);
      return null;
    }
  }, []);

  const loadUninvoicedSalesCount = useCallback(() => {
    const requestId = ++uninvoicedSalesCountRequest.current;
    api
      .get("/sales?invoiced=false&limit=1")
      .then((response) => {
        if (requestId !== uninvoicedSalesCountRequest.current) {
          return;
        }
        const data = response.data as { sales: unknown[]; total?: number };
        setUninvoicedSalesCount(
          typeof data.total === "number" ? data.total : data.sales.length
        );
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    loadTradeIns();
    fetchInvoicingStatus()
      .then((s) => {
        const active = s.enabled && s.module;
        setInvoicingReady(active);
        if (active) {
          loadUninvoicedSalesCount();
        } else {
          uninvoicedSalesCountRequest.current += 1;
          setUninvoicedSalesCount(0);
        }
      })
      .catch(() => {
        uninvoicedSalesCountRequest.current += 1;
        setInvoicingReady(false);
        setUninvoicedSalesCount(0);
      });
  }, [loadTradeIns, loadUninvoicedSalesCount]);

  useEffect(() => {
    fetchParts({ isActive: true, search: debounced || undefined, limit: 20 });
  }, [debounced, fetchParts]);

  const paidSum = useMemo(
    () => payments.reduce((s, p) => s + p.amount, 0),
    [payments]
  );
  const cashPaid = useMemo(
    () =>
      payments
        .filter((p) => p.method === "CASH")
        .reduce((s, p) => s + p.amount, 0),
    [payments]
  );

  const inCartQty = useCallback(
    (partId: string) =>
      cart
        .filter((l) => l.partId === partId)
        .reduce((s, l) => s + l.quantity, 0),
    [cart]
  );
  const remaining = useMemo(
    () => Math.round((cartTotal - paidSum) * 100) / 100,
    [cartTotal, paidSum]
  );
  // Overpayment is only valid when the excess can leave the till as change —
  // i.e. it was tendered in cash. Card/transfer overpay stays blocked.
  const changeDue = Math.max(0, Math.round((paidSum - cartTotal) * 100) / 100);
  const canComplete =
    cart.length > 0 &&
    (remaining === 0 || (changeDue > 0 && changeDue <= cashPaid + 0.001));

  const handleAddPayment = useCallback(() => {
    const amount = Number.parseFloat(payAmount.replace(",", "."));
    if (Number.isNaN(amount) || amount <= 0) {
      return;
    }
    setPayments((prev) => [
      ...prev,
      {
        amount,
        method: payMethod,
        uid: nextPayUid(),
        ...(payReference.trim() ? { reference: payReference.trim() } : {}),
      },
    ]);
    setPayAmount("");
    setPayReference("");
    setPayMethod("CASH");
  }, [payAmount, payMethod, payReference]);

  const openCheckout = useCallback(() => {
    latestCheckout.current += 1;
    setPayments([]);
    setPayAmount(cartTotal > 0 ? String(cartTotal) : "");
    setShowCheckout(true);
  }, [cartTotal]);

  const validateTradeInPrices = useCallback(
    async (receiptTab: Window | null, checkoutId: number): Promise<boolean> => {
      if (!cart.some((line) => line.tradeInId)) {
        return true;
      }
      const latestTradeIns = await loadTradeIns();
      if (checkoutId !== latestCheckout.current) {
        receiptTab?.close();
        return false;
      }
      if (!latestTradeIns) {
        receiptTab?.close();
        toast.error(t("pos.checkout_failed"));
        return false;
      }
      const latestTradeInById = new Map(
        latestTradeIns.map((tradeIn) => [tradeIn.id, tradeIn])
      );
      const priceChanged = cart.some((line) => {
        if (!line.tradeInId) {
          return false;
        }
        const latest = latestTradeInById.get(line.tradeInId);
        return (
          priceCents(line.seenResalePrice) !== priceCents(latest?.resalePrice)
        );
      });
      if (!priceChanged) {
        return true;
      }
      receiptTab?.close();
      toast.error(t("errors.trade_in_resale_price_changed"));
      return false;
    },
    [cart, loadTradeIns, t]
  );

  const handleCheckout = useCallback(async () => {
    if (checkoutPendingRef.current) {
      return;
    }
    checkoutPendingRef.current = true;
    setCheckoutPending(true);
    const checkoutId = ++latestCheckout.current;
    // window.open after `await` is popup-blocked — reserve the tab now.
    // With a configured ESC/POS printer the server prints directly, no tab.
    const thermal = usesThermalPrinter();
    const receiptTab = thermal ? null : window.open("", "_blank");
    try {
      if (!(await validateTradeInPrices(receiptTab, checkoutId))) {
        return;
      }
      const paymentsToSend = applyCashChange(payments, changeDue);
      const sale = await checkout(paymentsToSend.filter((p) => p.amount > 0));
      toast.success(t("pos.sale_completed", { code: sale.saleCode }), {
        action: invoicingReady
          ? {
              label: t("pos.issue_invoice"),
              onClick: () =>
                issueInvoiceToast(sale.id, t, canRecheckSettlement, () =>
                  loadUninvoicedSalesCount()
                ),
            }
          : undefined,
      });
      setShowCheckout(false);
      setPayments([]);
      loadTradeIns();
      loadUninvoicedSalesCount();
      if (thermal) {
        printSaleReceipt(sale.id);
      } else if (receiptTab) {
        receiptTab.location.href = `/api/sales/${sale.id}/receipt`;
      }
      api
        .get(`/sales/${sale.id}`)
        .then((detail) => {
          if (checkoutId === latestCheckout.current) {
            setCompletedSale(detail.data as CompletedSaleSummary);
          }
        })
        .catch(() => {
          if (checkoutId === latestCheckout.current) {
            setCompletedSale(null);
          }
        });
    } catch (err: unknown) {
      receiptTab?.close();
      const apiErr = err as ApiError & { message?: string };
      const code = (apiErr as { code?: string }).code;
      if (code === "INSUFFICIENT_STOCK") {
        toast.error(t("errors.insufficient_stock"));
      } else {
        toast.error(apiErr?.message ?? t("pos.checkout_failed"));
      }
    } finally {
      checkoutPendingRef.current = false;
      setCheckoutPending(false);
    }
  }, [
    checkout,
    payments,
    changeDue,
    invoicingReady,
    loadTradeIns,
    loadUninvoicedSalesCount,
    validateTradeInPrices,
    t,
    canRecheckSettlement,
  ]);

  return (
    <div className="mx-auto max-w-6xl px-4 py-6 pb-28 sm:px-6 lg:pb-6">
      <h1 className="font-extrabold font-headline text-2xl text-on-surface tracking-tight">
        {t("pos.title")}
      </h1>
      <p className="mt-1 font-body text-on-surface-variant text-sm">
        {t("pos.subtitle")}
      </p>
      {invoicingReady && uninvoicedSalesCount > 0 && (
        <Link
          className="mt-3 inline-flex min-h-10 items-center gap-2 rounded-xl bg-warning/10 px-3 font-semibold text-sm text-warning hover:bg-warning/15"
          to="/sales?invoiced=false"
        >
          <Icon name="receipt_long" size="sm" />
          {t("pos.uninvoiced_sales_warning", {
            count: uninvoicedSalesCount,
          })}
        </Link>
      )}

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        {/* Catalog browser */}
        <div className="lg:col-span-2">
          <input
            className="h-12 w-full rounded-xl bg-surface-container-highest px-4 text-on-surface placeholder:text-outline"
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("pos.search_placeholder")}
            type="text"
            value={search}
          />

          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
            {parts.map((p) => {
              const inCart = inCartQty(p.id);
              const available = p.stockQuantity - inCart;
              const soldOut = p.stockQuantity <= 0;
              const unavailable = soldOut || available <= 0;
              return (
                <button
                  className={`flex flex-col rounded-xl p-3 text-start transition-colors ${
                    unavailable
                      ? "bg-surface-container-low opacity-50"
                      : "bg-surface-container hover:bg-surface-container-high"
                  }`}
                  disabled={unavailable}
                  key={p.id}
                  onClick={() =>
                    addCatalogPart({
                      category: p.category,
                      defaultPrice: Number(p.defaultPrice ?? 0),
                      id: p.id,
                      name: p.name,
                      stockQuantity: p.stockQuantity,
                    })
                  }
                  type="button"
                >
                  <span className="line-clamp-2 font-bold font-headline text-on-surface text-sm">
                    {p.name}
                  </span>
                  <span className="mt-auto pt-2 font-bold text-primary text-sm">
                    {fmt(Number(p.defaultPrice ?? 0))}
                  </span>
                  <span className="font-label text-on-surface-variant text-xs">
                    {t("pos.stock_label")}: {soldOut ? 0 : available}
                    {inCart > 0 && !soldOut && (
                      <span className="text-primary">
                        {" "}
                        · {t("pos.in_cart_short")} {inCart}
                      </span>
                    )}
                  </span>
                  {soldOut && <RestockHint partId={p.id} />}
                </button>
              );
            })}
          </div>

          {isLoading && (
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
              {["a", "b", "c", "d", "e", "f"].map((k) => (
                <CardSkeleton key={k} />
              ))}
            </div>
          )}

          {!isLoading && parts.length === 0 && (
            <div className="mt-4 rounded-2xl bg-surface-container-low px-6 py-10 text-center">
              <p className="font-body text-on-surface-variant text-sm">
                {t("pos.no_parts_found")}
              </p>
            </div>
          )}

          {tradeIns.length > 0 && (
            <div className="mt-4 rounded-xl bg-surface-container-low p-3">
              <p className="mb-2 font-bold font-headline text-on-surface text-sm">
                {t("pos.used_tradeins")}
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {tradeIns.map((ti) => {
                  const inCart = cart.some((line) => line.tradeInId === ti.id);
                  const resalePrice = positiveResalePrice(ti.resalePrice);
                  const priceText =
                    tradeInPrices[ti.id] ??
                    (resalePrice === null ? "" : (ti.resalePrice ?? ""));
                  const price = Number(priceText.replace(",", "."));
                  const missingResalePrice = resalePrice === null;
                  const validPrice =
                    priceText.trim() !== "" &&
                    Number.isFinite(price) &&
                    price > 0;
                  return (
                    <div
                      className="rounded-lg bg-surface-container p-2"
                      key={ti.id}
                    >
                      <span className="block font-semibold text-on-surface text-sm">
                        {ti.deviceBrand} {ti.deviceModel}
                      </span>
                      <span className="text-on-surface-variant text-xs">
                        {ti.code}
                      </span>
                      <div className="mt-2 flex gap-2">
                        <Input
                          aria-label={t("pos.tradein_price_prompt", {
                            device: `${ti.deviceBrand} ${ti.deviceModel}`,
                          })}
                          className="min-h-10 w-0 flex-1 rounded-lg bg-surface-container-lowest px-2 text-on-surface text-sm"
                          disabled={inCart || !canOverridePrice}
                          inputMode="decimal"
                          onChange={(e) =>
                            setTradeInPrices((prev) => ({
                              ...prev,
                              [ti.id]: e.target.value,
                            }))
                          }
                          placeholder="0,00"
                          value={priceText}
                        />
                        <button
                          className="min-h-10 rounded-lg bg-primary px-3 font-bold text-on-primary text-xs disabled:opacity-40"
                          disabled={inCart || !validPrice}
                          onClick={() =>
                            addTradeInItem({
                              name: `${ti.deviceBrand} ${ti.deviceModel} (${ti.code})`,
                              seenResalePrice: resalePrice,
                              tradeInId: ti.id,
                              unitPrice: price,
                            })
                          }
                          type="button"
                        >
                          {t("pos.add_to_cart")}
                        </button>
                      </div>
                      {missingResalePrice && (
                        <p className="mt-2 text-error text-xs">
                          {t("errors.trade_in_resale_price_required")}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <button
            className="mt-4 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-surface-container-high px-4 font-bold font-headline text-on-surface text-sm hover:bg-surface-container-highest"
            onClick={() => setShowCustomForm(true)}
            type="button"
          >
            <Icon className="text-[18px]" name="add" />
            {t("pos.add_custom_item")}
          </button>
        </div>

        {/* Cart */}
        <div className="rounded-2xl bg-surface-container p-5" ref={cartRef}>
          <div className="flex items-center justify-between">
            <h2 className="font-bold font-headline text-base text-on-surface">
              {t("pos.cart")}
            </h2>
            {cart.length > 0 && (
              <button
                className="font-label text-on-surface-variant text-xs hover:text-error"
                onClick={clearCart}
                type="button"
              >
                {t("pos.clear_cart")}
              </button>
            )}
          </div>

          {cart.length === 0 && (
            <p className="mt-3 font-body text-on-surface-variant text-sm">
              {t("pos.cart_empty")}
            </p>
          )}

          <ul className="mt-3 space-y-2">
            {cart.map((line, idx) => (
              <li
                className="flex items-center gap-2 rounded-xl bg-surface-container-lowest p-2.5"
                key={line.uid}
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold text-on-surface text-sm">
                    {line.name}
                  </p>
                  <p className="font-label text-on-surface-variant text-xs">
                    {fmt(line.unitPrice)}
                  </p>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    aria-label={t("pos.decrease")}
                    className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg bg-surface-container-highest text-on-surface"
                    onClick={() => updateQuantity(idx, line.quantity - 1)}
                    type="button"
                  >
                    −
                  </button>
                  <span className="w-6 text-center font-bold text-sm">
                    {line.quantity}
                  </span>
                  <button
                    aria-label={
                      line.stockQuantity !== null &&
                      line.quantity >= line.stockQuantity
                        ? t("pos.max_stock_reached")
                        : t("pos.increase")
                    }
                    className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg bg-surface-container-highest text-on-surface disabled:cursor-not-allowed disabled:opacity-30"
                    disabled={
                      Boolean(line.tradeInId) ||
                      (line.stockQuantity !== null &&
                        line.quantity >= line.stockQuantity)
                    }
                    onClick={() => updateQuantity(idx, line.quantity + 1)}
                    type="button"
                  >
                    +
                  </button>
                </div>
                <button
                  aria-label={t("pos.remove_line")}
                  className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-outline hover:bg-error/10 hover:text-error"
                  onClick={() => removeLine(idx)}
                  type="button"
                >
                  <Icon className="text-[16px]" name="close" />
                </button>
              </li>
            ))}
          </ul>

          <div className="mt-4 flex items-baseline justify-between border-outline-variant border-t pt-3">
            <span className="font-bold font-label text-on-surface-variant text-xs uppercase">
              {t("pos.total")}
            </span>
            <span className="font-extrabold font-headline text-primary text-xl">
              {fmt(cartTotal)}
            </span>
          </div>

          <Can perm={{ sales: ["create"] }}>
            <button
              className="mt-4 w-full rounded-xl bg-primary py-3 font-bold font-headline text-on-primary text-sm disabled:opacity-50"
              disabled={cart.length === 0}
              onClick={openCheckout}
              type="button"
            >
              {t("pos.checkout")}
            </button>
          </Can>
        </div>
      </div>

      {/* Mobile checkout shortcut: the cart sits after a long catalogue, so
          keep the running total and the next action permanently in reach. */}
      {cart.length > 0 && (
        <div className="fixed inset-x-0 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-30 border-outline-variant border-t bg-surface-container-low/95 px-3 py-2 backdrop-blur-sm lg:hidden">
          <button
            className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl bg-primary px-4 text-on-primary"
            onClick={() =>
              cartRef.current?.scrollIntoView({
                behavior: "smooth",
                block: "center",
              })
            }
            type="button"
          >
            <span className="font-semibold text-sm">
              {t("pos.mobile_cart_summary", {
                count: cart.reduce((n, line) => n + line.quantity, 0),
                total: fmt(cartTotal),
              })}
            </span>
            <span className="flex shrink-0 items-center gap-1 font-bold text-sm">
              {t("pos.mobile_view_cart")}
              <Icon className="text-[18px]" name="arrow_forward" />
            </span>
          </button>
        </div>
      )}

      {/* Custom item dialog */}
      {showCustomForm && (
        <div
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center px-4"
          role="dialog"
        >
          <button
            aria-label={t("close_modal")}
            className="absolute inset-0 bg-overlay"
            onClick={() => setShowCustomForm(false)}
            type="button"
          />
          <div
            className="modal-surface pointer-events-auto relative z-10 w-full max-w-sm rounded-xl bg-surface-container-lowest p-6 shadow-2xl"
            ref={customFormRef}
          >
            <h2 className="font-bold font-headline text-lg text-on-surface">
              {t("pos.add_custom_item")}
            </h2>
            <div className="mt-4 space-y-3">
              <input
                aria-label={t("pos.custom_name")}
                className="h-12 w-full rounded-xl bg-surface-container-highest px-4 text-on-surface"
                onChange={(e) => setCustomName(e.target.value)}
                placeholder={t("pos.custom_name")}
                type="text"
                value={customName}
              />
              <input
                aria-label={t("pos.custom_price")}
                className="h-12 w-full rounded-xl bg-surface-container-highest px-4 text-on-surface"
                inputMode="decimal"
                min="0"
                onChange={(e) => setCustomPrice(e.target.value)}
                placeholder={t("pos.custom_price")}
                type="number"
                value={customPrice}
              />
              <input
                aria-label={t("pos.custom_qty")}
                className="h-12 w-full rounded-xl bg-surface-container-highest px-4 text-on-surface"
                inputMode="numeric"
                min="1"
                onChange={(e) => setCustomQty(e.target.value)}
                placeholder={t("pos.custom_qty")}
                type="number"
                value={customQty}
              />
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                className="px-4 py-2 font-bold font-headline text-on-surface-variant text-sm"
                onClick={() => setShowCustomForm(false)}
                type="button"
              >
                {t("cancel")}
              </button>
              <button
                className="rounded-xl bg-primary px-5 py-2 font-bold font-headline text-on-primary text-sm disabled:opacity-50"
                disabled={
                  !(
                    customName.trim() &&
                    Number.parseFloat(customPrice.replace(",", ".")) >= 0
                  )
                }
                onClick={() => {
                  addCustomItem({
                    name: customName.trim(),
                    quantity: Number.parseInt(customQty, 10) || 1,
                    unitPrice: Number.parseFloat(customPrice.replace(",", ".")),
                  });
                  setCustomName("");
                  setCustomPrice("");
                  setCustomQty("1");
                  setShowCustomForm(false);
                }}
                type="button"
              >
                {t("pos.add_to_cart")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Checkout dialog */}
      {showCheckout && (
        <div
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center px-4"
          role="dialog"
        >
          <button
            aria-label={t("close_modal")}
            className="absolute inset-0 bg-overlay"
            onClick={closeCheckout}
            type="button"
          />
          <div
            className="modal-surface relative z-10 flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-xl bg-surface-container-lowest shadow-2xl"
            ref={checkoutRef}
          >
            <div className="border-outline-variant border-b px-6 py-4">
              <h2 className="font-bold font-headline text-lg text-on-surface">
                {t("pos.checkout")}
              </h2>
              <p className="font-label text-on-surface-variant text-xs">
                {t("pos.total")}: {fmt(cartTotal)}
              </p>
            </div>

            <div className="flex-1 overflow-y-auto p-6">
              <div className="flex gap-2">
                <select
                  aria-label={t("payments.method")}
                  className="h-11 flex-1 rounded-xl bg-surface-container-highest px-3 text-on-surface"
                  onChange={(e) =>
                    setPayMethod(e.target.value as PaymentMethodType)
                  }
                  value={payMethod}
                >
                  {PAYMENT_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {t(`payment_method.${m}`)}
                    </option>
                  ))}
                </select>
                <input
                  aria-label={t("pos.amount")}
                  className="h-11 w-28 rounded-xl bg-surface-container-highest px-3 text-on-surface"
                  inputMode="decimal"
                  min="0.01"
                  onChange={(e) => setPayAmount(e.target.value)}
                  placeholder={t("pos.amount")}
                  step="0.01"
                  type="number"
                  value={payAmount}
                />
              </div>
              <input
                aria-label={t("payments.reference_placeholder")}
                className="mt-2 h-11 w-full rounded-xl bg-surface-container-highest px-4 text-on-surface"
                onChange={(e) => setPayReference(e.target.value)}
                placeholder={t("payments.reference_placeholder")}
                type="text"
                value={payReference}
              />
              <button
                className="mt-2 w-full rounded-xl bg-surface-container-high py-2.5 font-bold font-headline text-on-surface text-sm disabled:opacity-50"
                disabled={!(Number.parseFloat(payAmount) > 0)}
                onClick={handleAddPayment}
                type="button"
              >
                {t("pos.add_payment_line")}
              </button>

              {payments.length > 0 && (
                <ul className="mt-3 space-y-1.5">
                  {payments.map((p, idx) => (
                    <li
                      className="flex items-center justify-between rounded-lg bg-surface-container-low px-3 py-2 text-sm"
                      key={p.uid}
                    >
                      <span>
                        {t(`payment_method.${p.method}`)} · {fmt(p.amount)}
                      </span>
                      <button
                        className="text-on-surface-variant hover:text-error"
                        onClick={() =>
                          setPayments((prev) =>
                            prev.filter((_, i) => i !== idx)
                          )
                        }
                        type="button"
                      >
                        <Icon className="text-[16px]" name="close" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <div className="mt-4 flex items-baseline justify-between">
                <span className="font-bold font-label text-on-surface-variant text-xs uppercase">
                  {t("pos.remaining")}
                </span>
                <span
                  className={`font-extrabold font-headline ${remaining <= 0 ? "text-primary" : "text-error"}`}
                >
                  {fmt(Math.max(0, remaining))}
                </span>
              </div>
              {changeDue > 0 && (
                <div className="mt-1 flex items-baseline justify-between">
                  <span className="font-bold font-label text-on-surface-variant text-xs uppercase">
                    {t("pos.change_due")}
                  </span>
                  <span className="font-extrabold font-headline text-on-surface">
                    {fmt(changeDue)}
                  </span>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-3 border-outline-variant border-t px-6 py-4">
              <Button onClick={closeCheckout} type="button" variant="secondary">
                {t("cancel")}
              </Button>
              <Button
                disabled={!canComplete || checkoutPending || isCheckingOut}
                loading={checkoutPending || isCheckingOut}
                onClick={handleCheckout}
                type="button"
              >
                {t("pos.complete_sale")}
              </Button>
            </div>
          </div>
        </div>
      )}

      {completedSale && (
        <SaleCompletedDialog
          fmt={fmt}
          onChanged={() => {
            if (!completedSale.id) {
              return;
            }
            api
              .get(`/sales/${completedSale.id}`)
              .then((detail) => {
                setCompletedSale(detail.data as CompletedSaleSummary);
              })
              .catch(() => undefined);
          }}
          onClose={() => setCompletedSale(null)}
          sale={completedSale}
          t={t}
        />
      )}
    </div>
  );
}
