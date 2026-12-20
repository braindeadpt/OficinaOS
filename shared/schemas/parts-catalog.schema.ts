import { PartCategory } from "@shared/constants";
import { z } from "zod";

const itemCodeSchema = z
  .string()
  .trim()
  .min(2)
  .max(60)
  .regex(/^[A-Z0-9][A-Z0-9-]*$/i);

/** Query-string boolean — z.coerce.boolean() maps "false" -> true. */
const stringBoolean = z.enum(["true", "false"]).transform((v) => v === "true");

export const createPartSchema = z.object({
  code: itemCodeSchema.optional(),
  name: z.string().min(1, { error: "validations.part_name_required" }).max(120),
  category: z.enum([
    PartCategory.SCREEN,
    PartCategory.BATTERY,
    PartCategory.CHARGING_PORT,
    PartCategory.CAMERA,
    PartCategory.SPEAKER,
    PartCategory.MICROPHONE,
    PartCategory.MOTHERBOARD,
    PartCategory.HOUSING,
    PartCategory.BUTTON,
    PartCategory.OTHER,
  ]),
  defaultPrice: z
    .number()
    .min(0, { error: "validations.price_positive" })
    .max(99_999_999.99),
  supplier: z.string().max(120).optional(),
  /** Link to a Supplier record; the free-text supplier stays for display. */
  supplierId: z.string().nullable().optional(),
  listedOnline: z.boolean().optional(),
  stockQuantity: z.number().int().min(0).optional(),
  reorderLevel: z.number().int().min(0).optional(),
});

export const updatePartSchema = z
  .object({
    code: itemCodeSchema.optional(),
    name: z.string().min(1).max(120).optional(),
    category: z
      .enum([
        PartCategory.SCREEN,
        PartCategory.BATTERY,
        PartCategory.CHARGING_PORT,
        PartCategory.CAMERA,
        PartCategory.SPEAKER,
        PartCategory.MICROPHONE,
        PartCategory.MOTHERBOARD,
        PartCategory.HOUSING,
        PartCategory.BUTTON,
        PartCategory.OTHER,
      ])
      .optional(),
    defaultPrice: z.number().min(0).max(99_999_999.99).optional(),
    /** null limpa o custo; undefined deixa-o intocado. */
    costPrice: z.number().min(0).max(99_999_999.99).nullable().optional(),
    supplier: z.string().max(120).optional(),
    /** null clears the link; undefined leaves it untouched. */
    supplierId: z.string().nullable().optional(),
    isActive: z.boolean().optional(),
    listedOnline: z.boolean().optional(),
    /** Absolute counted quantity from a physical stock count. */
    stockQuantity: z.number().int().min(0).optional(),
    /**
     * Stock observed when the count started. Required with `stockQuantity` so a
     * concurrent sale cannot be overwritten: the server refuses if live stock
     * no longer matches this baseline.
     */
    expectedStock: z.number().int().min(0).optional(),
    reorderLevel: z.number().int().min(0).optional(),
  })
  .refine(
    (value) =>
      value.stockQuantity === undefined || value.expectedStock !== undefined,
    { message: "validations.expected_stock_required", path: ["expectedStock"] }
  );

export const listPartsQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().optional(),
  category: z.string().optional(),
  isActive: stringBoolean.optional(),
  needsRestock: stringBoolean.optional(),
});

export const togglePartStatusSchema = z.object({
  isActive: z.boolean(),
});

export const createStockMovementSchema = z.object({
  /** Signed delta for adjustments; positive count for purchases. */
  quantity: z
    .number()
    .int()
    .min(-10_000)
    .max(10_000)
    .refine((v) => v !== 0, { error: "validations.valid_quantity" }),
  unitCost: z.number().min(0).max(99_999_999.99).optional(),
  supplier: z.string().trim().max(120).optional(),
  reference: z.string().trim().max(120).optional(),
  note: z.string().trim().max(500).optional(),
});

export type CreateStockMovementInput = z.infer<
  typeof createStockMovementSchema
>;

export type CreatePartInput = z.infer<typeof createPartSchema>;
export type UpdatePartInput = z.infer<typeof updatePartSchema>;
export type ListPartsQueryInput = z.infer<typeof listPartsQuerySchema>;
export type TogglePartStatusInput = z.infer<typeof togglePartStatusSchema>;
