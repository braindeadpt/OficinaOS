import type { PartCategoryType } from "@shared/constants";
import { PartCategory } from "@shared/constants";
import type { PartsCatalog } from "@shared/types";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import ConfirmDiscardDialog from "@/components/ui/confirm-discard-dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useCan } from "@/hooks/use-can";
import { useCurrencySymbol } from "@/hooks/use-format-currency";
import { useModalEffects } from "@/hooks/use-modal-effects";
import api from "@/lib/api";

interface SupplierOption {
  id: string;
  name: string;
}

interface AddPartFormData {
  category: PartCategoryType | "";
  code: string;
  costPrice: string;
  defaultPrice: string;
  isActive: boolean;
  listedOnline: boolean;
  name: string;
  reorderLevel: string;
  /** Opening stock — create only; later changes go through stock movements. */
  stockQuantity: string;
  supplier: string;
  /** Linked Supplier record — "" means none. */
  supplierId: string;
}

export type AddPartSubmitData = Omit<
  AddPartFormData,
  | "code"
  | "costPrice"
  | "defaultPrice"
  | "reorderLevel"
  | "stockQuantity"
  | "supplierId"
> & {
  code?: string;
  costPrice?: number | null;
  defaultPrice: number;
  reorderLevel: number;
  stockQuantity?: number;
  /** Stock observed when the edit form opened — required with stockQuantity. */
  expectedStock?: number;
  /** null clears the supplier link on update. */
  supplierId: string | null;
};

interface AddPartModalProps {
  editingPart?: PartsCatalog | null;
  onClose: () => void;
  onSubmit: (data: AddPartSubmitData) => void;
}

const CATEGORIES: PartCategoryType[] = Object.values(PartCategory);
const PRICE_REGEX = /^\d*([.,]\d{0,2})?$/;
const INT_REGEX = /^\d{0,6}$/;

function parseAmount(raw: string): number {
  return Number.parseFloat(raw.replace(",", "."));
}

const INITIAL_FORM: AddPartFormData = {
  name: "",
  code: "",
  category: "",
  costPrice: "",
  defaultPrice: "",
  supplier: "",
  supplierId: "",
  isActive: true,
  listedOnline: false,
  reorderLevel: "",
  stockQuantity: "",
};

function isDirty(
  form: AddPartFormData,
  editingPart: PartsCatalog | null | undefined
): boolean {
  if (editingPart) {
    return (
      form.name !== editingPart.name ||
      form.code !== editingPart.code ||
      form.category !== editingPart.category ||
      parseAmount(form.defaultPrice) !== Number(editingPart.defaultPrice) ||
      form.costPrice !==
        (editingPart.costPrice === null || editingPart.costPrice === undefined
          ? ""
          : String(editingPart.costPrice)) ||
      form.supplier !== (editingPart.supplier ?? "") ||
      form.supplierId !== (editingPart.supplierId ?? "") ||
      form.isActive !== editingPart.isActive ||
      form.listedOnline !== editingPart.listedOnline ||
      form.reorderLevel !== String(editingPart.reorderLevel ?? 0) ||
      form.stockQuantity !== String(editingPart.stockQuantity ?? 0)
    );
  }
  return (
    form.name !== INITIAL_FORM.name ||
    form.code !== INITIAL_FORM.code ||
    form.category !== INITIAL_FORM.category ||
    form.defaultPrice !== INITIAL_FORM.defaultPrice ||
    form.supplier !== INITIAL_FORM.supplier ||
    form.supplierId !== INITIAL_FORM.supplierId ||
    form.isActive !== INITIAL_FORM.isActive ||
    form.listedOnline !== INITIAL_FORM.listedOnline ||
    form.reorderLevel !== INITIAL_FORM.reorderLevel ||
    form.stockQuantity !== INITIAL_FORM.stockQuantity
  );
}

function changedCostPrice(
  isEditing: boolean,
  rawCost: string,
  editingPart: PartsCatalog | null | undefined
): number | null | undefined {
  if (!isEditing) {
    return;
  }
  const submittedCost = rawCost.trim() === "" ? null : parseAmount(rawCost);
  const originalCost =
    editingPart?.costPrice === null || editingPart?.costPrice === undefined
      ? null
      : Number(editingPart.costPrice);
  return submittedCost === originalCost ? undefined : submittedCost;
}

export default function AddPartModal({
  editingPart,
  onClose,
  onSubmit,
}: AddPartModalProps) {
  const currencyLabel = useCurrencySymbol();
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);

  const isEditing = !!editingPart;

  const [form, setForm] = useState<AddPartFormData>(() => {
    if (editingPart) {
      return {
        name: editingPart.name,
        code: editingPart.code,
        category: editingPart.category as PartCategoryType,
        costPrice:
          editingPart.costPrice === null || editingPart.costPrice === undefined
            ? ""
            : String(editingPart.costPrice),
        defaultPrice: String(editingPart.defaultPrice),
        supplier: editingPart.supplier ?? "",
        supplierId: editingPart.supplierId ?? "",
        isActive: editingPart.isActive,
        listedOnline: editingPart.listedOnline,
        reorderLevel: String(editingPart.reorderLevel ?? 0),
        stockQuantity: String(editingPart.stockQuantity ?? 0),
      };
    }
    return { ...INITIAL_FORM };
  });
  const [errors, setErrors] = useState<
    Partial<Record<"name" | "category" | "costPrice" | "defaultPrice", string>>
  >({});
  const [showConfirmClose, setShowConfirmClose] = useState(false);
  const [supplierOptions, setSupplierOptions] = useState<SupplierOption[]>([]);
  const canViewCost = useCan({ parts: ["viewCost"] });

  // Active suppliers for the link select — failure is non-fatal, the
  // free-text supplier field still works.
  useEffect(() => {
    api
      .get("/suppliers")
      .then((res) => setSupplierOptions(res.data?.data ?? []))
      .catch(() => setSupplierOptions([]));
  }, []);

  const update = useCallback(
    <K extends keyof AddPartFormData>(key: K, value: AddPartFormData[K]) => {
      setForm((prev) => ({ ...prev, [key]: value }));
      if (key === "name" && value.toString().trim()) {
        setErrors((prev) => ({ ...prev, name: undefined }));
      }
      if (key === "category" && value) {
        setErrors((prev) => ({ ...prev, category: undefined }));
      }
      if (key === "defaultPrice" && value && parseAmount(String(value)) > 0) {
        setErrors((prev) => ({ ...prev, defaultPrice: undefined }));
      }
    },
    []
  );

  const handleRequestClose = useCallback(() => {
    if (isDirty(form, editingPart ?? null)) {
      setShowConfirmClose(true);
    } else {
      onClose();
    }
  }, [form, editingPart, onClose]);

  // Escape goes through the dirty-check confirm, not straight to onClose.
  useModalEffects(true, handleRequestClose, dialogRef);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const newErrors: Partial<
      Record<"name" | "category" | "costPrice" | "defaultPrice", string>
    > = {};
    if (!form.name.trim()) {
      newErrors.name = t("add_part_modal.error_name_required");
    }
    if (!form.category) {
      newErrors.category = t("add_part_modal.error_category_required");
    }
    const priceVal = parseAmount(form.defaultPrice);
    if (!form.defaultPrice || Number.isNaN(priceVal) || priceVal <= 0) {
      newErrors.defaultPrice = t("add_part_modal.error_price_invalid");
    }
    const rawCost = form.costPrice.trim();
    if (rawCost !== "" && Number.isNaN(parseAmount(rawCost))) {
      newErrors.costPrice = t("add_part_modal.error_price_invalid");
    }
    if (Object.keys(newErrors).length > 0) {
      setErrors(newErrors);
      return;
    }
    const costPrice = changedCostPrice(isEditing, form.costPrice, editingPart);
    onSubmit({
      costPrice,
      name: form.name,
      code: form.code.trim() || undefined,
      category: form.category as PartCategoryType,
      defaultPrice: priceVal,
      supplier: form.supplier,
      supplierId: form.supplierId || null,
      isActive: form.isActive,
      listedOnline: form.listedOnline,
      reorderLevel: Number.parseInt(form.reorderLevel, 10) || 0,
      stockQuantity: Number.parseInt(form.stockQuantity, 10) || 0,
      expectedStock: isEditing ? (editingPart?.stockQuantity ?? 0) : undefined,
    });
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <button
        aria-hidden="true"
        className="absolute inset-0 bg-overlay backdrop-blur-[20px]"
        onClick={handleRequestClose}
        tabIndex={-1}
        type="button"
      />
      <ConfirmDiscardDialog
        onDiscard={onClose}
        onKeepEditing={() => setShowConfirmClose(false)}
        open={showConfirmClose}
      />
      <div
        aria-labelledby="add-part-modal-title"
        aria-modal="true"
        className="relative z-10 mx-4 max-h-[90dvh] w-full max-w-[560px] overflow-y-auto rounded-2xl bg-surface-container-lowest shadow-2xl"
        id="add-part-modal"
        ref={dialogRef}
        role="dialog"
      >
        <form onSubmit={handleSubmit}>
          <div className="bg-surface-container-low px-6 py-5">
            <div className="flex items-center justify-between">
              <div>
                <h2
                  className="font-bold font-headline text-on-surface text-xl tracking-tight"
                  id="add-part-modal-title"
                >
                  {isEditing ? t("edit_part") : t("add_part_modal.title")}
                </h2>
                <p className="mt-0.5 text-on-surface-variant text-sm">
                  {t("add_part_modal.subtitle")}
                </p>
              </div>
              <button
                aria-label={t("close")}
                className="flex h-11 w-11 items-center justify-center rounded-xl text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
                onClick={handleRequestClose}
                type="button"
              >
                <Icon name="close" size="sm" />
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-5 px-6 py-6">
            <div>
              <Label className="mb-2 block" htmlFor="part-name">
                {t("add_part_modal.part_name")}
              </Label>
              <Input
                aria-describedby={errors.name ? "error-part-name" : undefined}
                aria-invalid={!!errors.name || undefined}
                autoComplete="off"
                id="part-name"
                onChange={(e) => update("name", e.target.value)}
                placeholder={t("add_part_modal.part_name_placeholder")}
                required
                value={form.name}
              />
              {errors.name && (
                <p
                  className="mt-1.5 rounded-lg bg-error-container px-3 py-1.5 font-bold text-on-error-container text-xs"
                  id="error-part-name"
                  role="alert"
                >
                  {errors.name}
                </p>
              )}
            </div>

            <div>
              <Label className="mb-2 block" htmlFor="part-code">
                {t("article_code")}
              </Label>
              <Input
                autoComplete="off"
                id="part-code"
                onChange={(e) => update("code", e.target.value)}
                placeholder="P-000001"
                value={form.code}
              />
              <p className="mt-1 text-on-surface-variant text-xs">
                {t("article_code_hint")}
              </p>
            </div>

            <div>
              <Label className="mb-2 block" htmlFor="part-category">
                {t("add_part_modal.category")}
              </Label>
              <div className="relative">
                <Select
                  aria-describedby={
                    errors.category ? "error-part-category" : undefined
                  }
                  aria-invalid={!!errors.category || undefined}
                  id="part-category"
                  onChange={(e) =>
                    update("category", e.target.value as PartCategoryType)
                  }
                  required
                  value={form.category}
                >
                  <option disabled value="">
                    {t("add_part_modal.category_placeholder")}
                  </option>
                  {CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {t(`part_category.${cat}`)}
                    </option>
                  ))}
                </Select>
                <span className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2">
                  <Icon name="expand_more" size="sm" />
                </span>
              </div>
              {errors.category && (
                <p
                  className="mt-1.5 rounded-lg bg-error-container px-3 py-1.5 font-bold text-on-error-container text-xs"
                  id="error-part-category"
                  role="alert"
                >
                  {errors.category}
                </p>
              )}
            </div>

            <div>
              <Label className="mb-2 block" htmlFor="part-price">
                {t("add_part_modal.default_price")}
              </Label>
              <div className="relative">
                <span className="absolute start-4 top-1/2 -translate-y-1/2 font-mono text-on-surface-variant text-sm">
                  {currencyLabel}
                </span>
                <Input
                  aria-describedby={
                    errors.defaultPrice ? "error-part-price" : undefined
                  }
                  aria-invalid={!!errors.defaultPrice || undefined}
                  autoComplete="off"
                  className="ps-10 font-mono"
                  id="part-price"
                  inputMode="decimal"
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === "" || PRICE_REGEX.test(val)) {
                      update("defaultPrice", val);
                    }
                  }}
                  placeholder="0"
                  required
                  value={form.defaultPrice}
                />
                {errors.defaultPrice && (
                  <p
                    className="mt-1.5 rounded-lg bg-error-container px-3 py-1.5 font-bold text-on-error-container text-xs"
                    id="error-part-price"
                    role="alert"
                  >
                    {errors.defaultPrice}
                  </p>
                )}
              </div>
            </div>

            {isEditing && canViewCost && (
              <div>
                <Label className="mb-2 block" htmlFor="part-cost-price">
                  {t("part_cost_price")}
                </Label>
                <div className="relative">
                  <span className="absolute start-4 top-1/2 -translate-y-1/2 font-mono text-on-surface-variant text-sm">
                    {currencyLabel}
                  </span>
                  <Input
                    aria-describedby={
                      errors.costPrice ? "error-part-cost-price" : undefined
                    }
                    aria-invalid={!!errors.costPrice || undefined}
                    autoComplete="off"
                    className="ps-10 font-mono"
                    id="part-cost-price"
                    inputMode="decimal"
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === "" || PRICE_REGEX.test(val)) {
                        update("costPrice", val);
                      }
                    }}
                    placeholder="—"
                    value={form.costPrice}
                  />
                </div>
                {errors.costPrice && (
                  <p
                    className="mt-1.5 rounded-lg bg-error-container px-3 py-1.5 font-bold text-on-error-container text-xs"
                    id="error-part-cost-price"
                    role="alert"
                  >
                    {errors.costPrice}
                  </p>
                )}
              </div>
            )}

            <div>
              <Label className="mb-2 block" htmlFor="part-supplier">
                {t("add_part_modal.supplier")}{" "}
                <span className="font-normal text-on-surface-variant text-xs normal-case tracking-normal">
                  ({t("add_part_modal.optional")})
                </span>
              </Label>
              <Input
                autoComplete="off"
                id="part-supplier"
                onChange={(e) => update("supplier", e.target.value)}
                placeholder={t("add_part_modal.supplier_placeholder")}
                value={form.supplier}
              />
            </div>

            <div>
              <Label className="mb-2 block" htmlFor="part-supplier-link">
                {t("add_part_modal.supplier_link")}{" "}
                <span className="font-normal text-on-surface-variant text-xs normal-case tracking-normal">
                  ({t("add_part_modal.optional")})
                </span>
              </Label>
              <div className="relative">
                <Select
                  id="part-supplier-link"
                  onChange={(e) => {
                    const id = e.target.value;
                    update("supplierId", id);
                    const picked = supplierOptions.find((s) => s.id === id);
                    if (picked) {
                      update("supplier", picked.name);
                    }
                  }}
                  value={form.supplierId}
                >
                  <option value="">{t("add_part_modal.supplier_none")}</option>
                  {supplierOptions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </Select>
                <span className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2">
                  <Icon name="expand_more" size="sm" />
                </span>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <Label className="mb-2 block" htmlFor="part-stock">
                  {isEditing
                    ? t("add_part_modal.counted_stock")
                    : t("add_part_modal.initial_stock")}
                </Label>
                <Input
                  autoComplete="off"
                  className="font-mono"
                  id="part-stock"
                  inputMode="numeric"
                  onChange={(e) => {
                    if (INT_REGEX.test(e.target.value)) {
                      update("stockQuantity", e.target.value);
                    }
                  }}
                  placeholder="0"
                  value={form.stockQuantity}
                />
              </div>
              <div>
                <Label className="mb-2 block" htmlFor="part-reorder">
                  {t("add_part_modal.reorder_level")}
                </Label>
                <Input
                  aria-describedby="part-reorder-hint"
                  autoComplete="off"
                  className="font-mono"
                  id="part-reorder"
                  inputMode="numeric"
                  onChange={(e) => {
                    if (INT_REGEX.test(e.target.value)) {
                      update("reorderLevel", e.target.value);
                    }
                  }}
                  placeholder="0"
                  value={form.reorderLevel}
                />
                <p
                  className="mt-1 text-on-surface-variant text-xs"
                  id="part-reorder-hint"
                >
                  {t("add_part_modal.reorder_level_hint")}
                </p>
              </div>
            </div>

            <fieldset
              aria-labelledby="active-status-label"
              className="flex items-center justify-between rounded-xl border-none bg-surface-container-low px-4 py-3"
            >
              <div>
                <p
                  className="font-bold text-on-surface text-sm"
                  id="active-status-label"
                >
                  {t("add_part_modal.active_status")}
                </p>
                <p className="text-on-surface-variant text-xs">
                  {t("add_part_modal.active_status_desc")}
                </p>
              </div>
              <Switch
                ariaLabelledBy="active-status-label"
                checked={form.isActive}
                onChange={(val) => update("isActive", val)}
              />
            </fieldset>

            <fieldset
              aria-labelledby="listed-online-label"
              className="flex items-center justify-between rounded-xl border-none bg-surface-container-low px-4 py-3"
            >
              <div>
                <p
                  className="font-bold text-on-surface text-sm"
                  id="listed-online-label"
                >
                  {t("add_part_modal.listed_online")}
                </p>
                <p className="text-on-surface-variant text-xs">
                  {t("add_part_modal.listed_online_desc")}
                </p>
              </div>
              <Switch
                ariaLabelledBy="listed-online-label"
                checked={form.listedOnline}
                onChange={(val) => update("listedOnline", val)}
              />
            </fieldset>
          </div>

          <div className="flex items-center justify-end gap-3 px-6 py-4">
            <Button
              onClick={handleRequestClose}
              type="button"
              variant="secondary"
            >
              {t("add_part_modal.cancel")}
            </Button>
            <Button icon={isEditing ? "check" : "add"} type="submit">
              {isEditing ? t("save") : t("add_part_modal.add_part")}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
