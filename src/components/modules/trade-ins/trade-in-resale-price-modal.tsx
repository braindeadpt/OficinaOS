import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useModalEffects } from "@/hooks/use-modal-effects";
import { getErrorMessage } from "@/lib/api";
import { type TradeIn, updateTradeIn } from "@/lib/api-trade-ins";

interface Props {
  editorSession: number;
  onClose: (tradeInId: string, editorSession: number) => void;
  onSaved: (tradeInId: string, editorSession: number) => void;
  tradeIn: TradeIn;
}

export default function TradeInResalePriceModal({
  editorSession,
  onClose,
  onSaved,
  tradeIn,
}: Props) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [value, setValue] = useState(tradeIn.resalePrice ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useModalEffects(true, () => onClose(tradeIn.id, editorSession), dialogRef);

  const parsed = Number(value.replace(",", "."));
  const valid = value.trim() === "" || (Number.isFinite(parsed) && parsed > 0);

  const submit = async () => {
    if (!valid) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await updateTradeIn(tradeIn.id, {
        resalePrice: value.trim() === "" ? null : parsed,
      });
      toast.success(t("tradeins.resale_price_updated"));
      onSaved(tradeIn.id, editorSession);
    } catch (err) {
      setError(getErrorMessage(err, t("tradeins.resale_price_update_failed")));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      aria-labelledby="ti-resale-title"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      ref={dialogRef}
      role="dialog"
    >
      <button
        aria-label={t("close")}
        className="absolute inset-0 bg-overlay"
        onClick={() => onClose(tradeIn.id, editorSession)}
        type="button"
      />
      <div className="relative z-10 w-full max-w-sm rounded-2xl bg-surface-container-lowest p-6 shadow-2xl">
        <h2
          className="font-bold font-headline text-lg text-on-surface"
          id="ti-resale-title"
        >
          {t("tradeins.edit_resale_price")}
        </h2>
        <p className="mt-1 text-on-surface-variant text-sm">
          {tradeIn.code} · {tradeIn.deviceBrand} {tradeIn.deviceModel}
        </p>
        <div className="mt-4">
          <Field label={t("tradeins.resale_price")}>
            <Input
              autoFocus
              id="ti-edit-resale-price"
              inputMode="decimal"
              onChange={(e) => setValue(e.target.value)}
              placeholder="220.00"
              type="text"
              value={value}
            />
          </Field>
        </div>
        {error && <p className="mt-3 text-error text-sm">{error}</p>}
        <div className="mt-5 flex gap-3">
          <button
            className="flex-1 rounded-xl bg-surface-container-high px-4 py-3 font-bold font-headline text-on-surface text-sm"
            onClick={() => onClose(tradeIn.id, editorSession)}
            type="button"
          >
            {t("cancel")}
          </button>
          <button
            className="flex-1 rounded-xl bg-primary px-4 py-3 font-bold font-headline text-on-primary text-sm disabled:opacity-50"
            disabled={!valid || saving}
            onClick={submit}
            type="button"
          >
            {saving ? t("saving") : t("save")}
          </button>
        </div>
      </div>
    </div>
  );
}
