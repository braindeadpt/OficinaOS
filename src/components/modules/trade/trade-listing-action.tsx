import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { useCan } from "@/hooks/use-can";
import { useFormatCurrency } from "@/hooks/use-format-currency";
import { useModalEffects } from "@/hooks/use-modal-effects";
import { getErrorMessage } from "@/lib/api";
import {
  createTradeListing,
  fetchTradeListingPrefill,
  fetchTradeListingState,
  renderedTradePhotoUrl,
  type TradeListingLink,
  type TradeListingPrefill,
  type TradeListingSource,
} from "@/lib/api-trade-listings";

const CONDITIONS = ["NEW", "A_PLUS", "A", "B", "C", "FOR_PARTS"];
const CONDITION_KEYS: Record<string, string> = {
  NEW: "tradeSell.condition_NEW",
  A_PLUS: "tradeSell.condition_A_PLUS",
  A: "tradeSell.condition_A",
  B: "tradeSell.condition_B",
  C: "tradeSell.condition_C",
  FOR_PARTS: "tradeSell.condition_FOR_PARTS",
};
const STATUS_KEYS: Record<string, string> = {
  ACTIVE: "tradeSell.status_ACTIVE",
  DRAFT: "tradeSell.status_DRAFT",
  EXPIRED: "tradeSell.status_EXPIRED",
  SOLD: "tradeSell.status_SOLD",
  SOLD_OUT: "tradeSell.status_SOLD_OUT",
  SUSPENDED: "tradeSell.status_SUSPENDED",
  SUSPENDED_PENDING_REVIEW: "tradeSell.status_SUSPENDED_PENDING_REVIEW",
  WITHDRAWN: "tradeSell.status_WITHDRAWN",
};
const STATUS_CLASSES: Record<string, string> = {
  ACTIVE: "bg-success-container text-on-success-container",
  DRAFT: "bg-tertiary-container text-on-tertiary-container",
  SOLD: "bg-secondary-container text-on-secondary-container",
  SOLD_OUT: "bg-secondary-container text-on-secondary-container",
};

function statusLabel(t: (key: string) => string, status: string): string {
  const key = STATUS_KEYS[status];
  return key ? t(key) : status;
}

function StatusChip({
  link,
  stale,
}: {
  link: TradeListingLink;
  stale?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <a
      className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-xl px-3 font-bold font-label text-xs uppercase tracking-wider ${STATUS_CLASSES[link.status] ?? "bg-surface-container-high text-on-surface-variant"}`}
      href={link.url}
      rel="noreferrer"
      target="_blank"
      title={stale ? t("tradeSell.stateStale") : t("tradeSell.openInTrade")}
    >
      <Icon name="open_in_new" size="xs" />
      {t("tradeSell.tradeListing")}: {statusLabel(t, link.status)}
    </a>
  );
}

interface DialogProps {
  initialLink: TradeListingLink | null;
  onClose: () => void;
  onCreated: (link: TradeListingLink) => void;
  source: TradeListingSource;
  sourceId: string;
}

function TradeListingDialog({
  initialLink,
  onClose,
  onCreated,
  source,
  sourceId,
}: DialogProps) {
  const { t } = useTranslation();
  const fmt = useFormatCurrency();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [prefill, setPrefill] = useState<TradeListingPrefill | null>(null);
  const [brand, setBrand] = useState("");
  const [model, setModel] = useState("");
  const [capacity, setCapacity] = useState("");
  const [color, setColor] = useState("");
  const [condition, setCondition] = useState("B");
  const [region, setRegion] = useState("");
  const [price, setPrice] = useState("");
  const [selectedPhotos, setSelectedPhotos] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [link, setLink] = useState<TradeListingLink | null>(initialLink);
  const requestSeq = useRef(0);
  useModalEffects(true, onClose, dialogRef);

  const load = useCallback(
    async (nextCondition?: string, preserveForm = false) => {
      const seq = ++requestSeq.current;
      setError(null);
      setSubmitError(null);
      try {
        const data = await fetchTradeListingPrefill(
          source,
          sourceId,
          nextCondition
        );
        if (seq !== requestSeq.current) {
          return;
        }
        setPrefill(data);
        setLink(data.link);
        if (!preserveForm) {
          setBrand(data.draft.brand);
          setModel(data.draft.model);
          setCapacity(data.draft.capacity ?? "");
          setColor(data.draft.color ?? "");
          setCondition(data.draft.condition);
          setRegion(data.draft.region);
          setPrice("");
        }
      } catch (err) {
        if (seq === requestSeq.current) {
          setError(getErrorMessage(err, t("tradeSell.loadFailed")));
        }
      } finally {
        if (seq === requestSeq.current) {
          setLoading(false);
        }
      }
    },
    [source, sourceId, t]
  );

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  const changeCondition = (value: string) => {
    setCondition(value);
    load(value, true).catch(() => undefined);
  };

  const submit = async () => {
    if (!prefill) {
      return;
    }
    const priceNumber = Number(price.replace(",", "."));
    const priceCents = Math.round(priceNumber * 100);
    setSaving(true);
    setSubmitError(null);
    try {
      const result = await createTradeListing(source, sourceId, {
        brand: brand.trim(),
        capacity: capacity.trim() || undefined,
        color: color.trim() || undefined,
        condition,
        model: model.trim(),
        photoIds: Array.from(selectedPhotos),
        priceCents,
        region: region.trim(),
        tradeSellerId: prefill.account.sellerId,
      });
      setLink(result.link);
      onCreated(result.link);
      if (result.photoFailures > 0) {
        toast.warning(
          t("tradeSell.photoFailures", { count: result.photoFailures })
        );
      } else if (result.publishWarning) {
        toast.warning(t("tradeSell.publishWarning"));
      } else {
        toast.success(t("tradeSell.created"));
      }
    } catch (err) {
      setSubmitError(getErrorMessage(err, t("tradeSell.createFailed")));
    } finally {
      setSaving(false);
    }
  };

  const parsedPrice = Number(price.replace(",", "."));
  const valid =
    brand.trim() !== "" &&
    model.trim() !== "" &&
    region.trim() !== "" &&
    Number.isFinite(parsedPrice) &&
    parsedPrice > 0;
  const reference = prefill?.reference;
  const photos = prefill?.photos ?? [];

  return (
    <div
      aria-labelledby="trade-sell-title"
      aria-modal="true"
      className="fixed inset-0 z-[60] flex items-end justify-center p-0 sm:items-center sm:p-4"
      ref={dialogRef}
      role="dialog"
    >
      <button
        aria-label={t("close")}
        className="absolute inset-0 bg-overlay"
        onClick={onClose}
        tabIndex={-1}
        type="button"
      />
      <div className="relative z-10 max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-t-2xl bg-surface-container-lowest p-5 shadow-2xl sm:rounded-2xl sm:p-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2
              className="font-bold font-headline text-lg text-on-surface"
              id="trade-sell-title"
            >
              {t("tradeSell.title")}
            </h2>
            <p className="mt-1 text-on-surface-variant text-sm">
              {t("tradeSell.subtitle")}
            </p>
          </div>
          <Button
            aria-label={t("close")}
            icon="close"
            iconOnly
            onClick={onClose}
            size="sm"
            variant="ghost"
          />
        </div>

        {link && (
          <div className="mt-4 rounded-xl bg-surface-container-low p-4">
            <div className="flex flex-wrap items-center gap-3">
              <StatusChip link={link} />
              <span className="text-on-surface-variant text-sm">
                {t("tradeSell.idempotentHint")}
              </span>
            </div>
          </div>
        )}

        {loading && (
          <div className="mt-5 animate-pulse space-y-3">
            <div className="h-10 rounded bg-surface-container" />
            <div className="h-10 rounded bg-surface-container" />
            <div className="h-24 rounded bg-surface-container" />
          </div>
        )}

        {!loading && error && (
          <div className="mt-5 rounded-xl bg-error-container p-4 text-on-error-container">
            <p className="text-sm">{error}</p>
            <Button
              className="mt-3"
              icon="refresh"
              onClick={() => load(condition).catch(() => undefined)}
              size="sm"
              variant="secondary"
            >
              {t("retry")}
            </Button>
          </div>
        )}

        {!(loading || error) && prefill && (
          <div className="mt-5 space-y-4">
            <div className="rounded-xl bg-surface-container-low p-4">
              <p className="font-label text-on-surface-variant text-xs uppercase tracking-wider">
                {t("tradeSell.accountShown")}
              </p>
              <p className="mt-1 break-all text-on-surface text-sm">
                {prefill.account.sellerName ?? "—"} · {prefill.account.sellerId}
              </p>
            </div>

            <div className="rounded-xl border border-outline-variant/60 bg-surface-container-low p-4">
              <div className="flex items-start gap-2">
                <Icon
                  className="mt-0.5 text-tertiary"
                  name="shield_lock"
                  size="sm"
                />
                <div>
                  <p className="font-bold text-on-surface text-sm">
                    {t("tradeSell.privacyTitle")}
                  </p>
                  <p className="mt-1 text-on-surface-variant text-sm">
                    {t("tradeSell.privacyWarning")}
                  </p>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t("tradeSell.brand")}>
                <Input
                  id="trade-brand"
                  onChange={(e) => setBrand(e.target.value)}
                  value={brand}
                />
              </Field>
              <Field label={t("tradeSell.model")}>
                <Input
                  id="trade-model"
                  onChange={(e) => setModel(e.target.value)}
                  value={model}
                />
              </Field>
              <Field label={t("tradeSell.capacity")}>
                <Input
                  id="trade-capacity"
                  onChange={(e) => setCapacity(e.target.value)}
                  value={capacity}
                />
              </Field>
              <Field label={t("tradeSell.color")}>
                <Input
                  id="trade-color"
                  onChange={(e) => setColor(e.target.value)}
                  value={color}
                />
              </Field>
              <Field label={t("tradeSell.conditionLabel")}>
                <Select
                  id="trade-condition"
                  onChange={(e) => changeCondition(e.target.value)}
                  value={condition}
                >
                  {CONDITIONS.map((value) => (
                    <option key={value} value={value}>
                      {t(CONDITION_KEYS[value])}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t("tradeSell.region")}>
                <Input
                  id="trade-region"
                  onChange={(e) => setRegion(e.target.value)}
                  value={region}
                />
              </Field>
            </div>

            <div className="rounded-xl bg-surface-container-low p-4">
              <p className="font-label text-on-surface-variant text-xs uppercase tracking-wider">
                {t("tradeSell.referencePrice")}
              </p>
              {reference?.medianCents ? (
                <p className="mt-1 text-on-surface text-sm">
                  <span className="font-bold font-headline text-lg">
                    {fmt(reference.medianCents / 100)}
                  </span>
                  {" · "}
                  {t("tradeSell.referenceSamples", {
                    count: reference.samples,
                  })}
                </p>
              ) : (
                <p className="mt-1 text-on-surface-variant text-sm">
                  {t("tradeSell.referenceUnavailable")}
                </p>
              )}
            </div>

            <Field label={t("tradeSell.price")}>
              <Input
                autoFocus
                id="trade-price"
                inputMode="decimal"
                onChange={(e) => setPrice(e.target.value)}
                placeholder="220.00"
                value={price}
              />
            </Field>

            {photos.length > 0 && (
              <div>
                <p className="mb-2 font-bold text-on-surface text-sm">
                  {t("tradeSell.choosePhotos")}
                </p>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {photos.map((photo) => {
                    const selected = selectedPhotos.has(photo.id);
                    return (
                      <div
                        className={`overflow-hidden rounded-xl border-2 ${selected ? "border-primary" : "border-transparent"}`}
                        key={photo.id}
                      >
                        <a
                          href={renderedTradePhotoUrl(sourceId, photo.id)}
                          rel="noreferrer"
                          target="_blank"
                          title={t("tradeSell.inspectPhoto")}
                        >
                          <img
                            alt={t("tradeSell.photoAlt")}
                            className="h-36 w-full bg-surface-container object-contain"
                            height={288}
                            src={renderedTradePhotoUrl(sourceId, photo.id)}
                            width={320}
                          />
                        </a>
                        <Label
                          className="flex cursor-pointer items-center gap-1 bg-surface-container-low px-1 text-on-surface-variant text-xs"
                          htmlFor={`trade-photo-${photo.id}`}
                        >
                          <Checkbox
                            checked={selected}
                            id={`trade-photo-${photo.id}`}
                            onChange={(e) => {
                              setSelectedPhotos((current) => {
                                const next = new Set(current);
                                if (e.target.checked) {
                                  next.add(photo.id);
                                } else {
                                  next.delete(photo.id);
                                }
                                return next;
                              });
                            }}
                          />
                          {t("tradeSell.usePhoto")}
                        </Label>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {submitError && <p className="text-error text-sm">{submitError}</p>}
            <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              <Button onClick={onClose} variant="secondary">
                {t("cancel")}
              </Button>
              <Button disabled={!valid} loading={saving} onClick={submit}>
                {link
                  ? t("tradeSell.updateListing")
                  : t("tradeSell.createListing")}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function TradeListingAction({
  canCreate = true,
  source,
  sourceId,
}: {
  canCreate?: boolean;
  source: TradeListingSource;
  sourceId: string;
}) {
  const { t } = useTranslation();
  const [link, setLink] = useState<TradeListingLink | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [stale, setStale] = useState(false);
  const [open, setOpen] = useState(false);
  const canEdit = useCan(
    source === "job" ? { jobs: ["edit"] } : { tradeins: ["edit"] }
  );

  useEffect(() => {
    let cancelled = false;
    fetchTradeListingState(source, sourceId)
      .then((state) => {
        if (!cancelled) {
          setLink(state.link);
          setStale(!state.synced);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) {
          setLoaded(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [source, sourceId]);

  if (!loaded) {
    return null;
  }

  return (
    <>
      {link && <StatusChip link={link} stale={stale} />}
      {canEdit && canCreate && (
        <button
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-outline-variant/60 bg-surface-container-lowest px-4 font-medium text-on-surface-variant text-sm transition-colors hover:bg-surface-container hover:text-on-surface"
          onClick={() => setOpen(true)}
          type="button"
        >
          <Icon className="text-[18px]" name="storefront" />
          {link ? t("tradeSell.viewOrUpdate") : t("tradeSell.button")}
        </button>
      )}
      {open && (
        <TradeListingDialog
          initialLink={link}
          onClose={() => setOpen(false)}
          onCreated={(created) => {
            setLink(created);
            setStale(false);
          }}
          source={source}
          sourceId={sourceId}
        />
      )}
    </>
  );
}
