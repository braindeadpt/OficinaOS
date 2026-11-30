import {
  JobStatus,
  PartCategory,
  QC_CHECK_ITEMS,
  RepairCategory,
} from "@shared/constants";
import { DEVICE_CATEGORIES } from "@shared/constants/device-categories";
import { serialField } from "@shared/utils/imei";
import { z } from "zod";
import { opaqueIdSchema } from "./id.schema";
import { addPaymentSchema } from "./payment.schema";
import { phoneSchema } from "./phone.schema";
import { SIGNATURE_DATA_URL_RE } from "./signature.schema";

const repairCategoryValues = Object.values(RepairCategory) as [
  string,
  ...string[],
];
const jobStatusValues = Object.values(JobStatus) as [string, ...string[]];

export const photoStageQuerySchema = z.object({
  stage: z.enum(["INTAKE", "REPAIR", "FINAL"]).optional(),
});

export const intakeRepairItemSchema = z.object({
  repairId: z.string().max(64).optional(),
  repairName: z.string().min(1).max(120),
  category: z.enum(repairCategoryValues),
  price: z.number().min(0).max(99_999_999.99),
});

export const createJobSchema = z.object({
  customerEmail: z
    .string()
    .max(254)
    .email({ error: "validations.email" })
    .optional()
    .or(z.literal("")),
  customerId: opaqueIdSchema.optional(),
  customerName: z.string().min(1, { error: "validations.enter_name" }).max(120),
  customerPhone: phoneSchema,
  deviceBrand: z.string().min(1, { error: "validations.enter_brand" }).max(60),
  deviceBrandId: z.string().max(64).optional(),
  deviceModel: z.string().min(1, { error: "validations.enter_model" }).max(120),
  // When the intake creates a brand-new device model, the picked type is
  // stored on it. Existing models keep their own category.
  deviceCategory: z.enum(DEVICE_CATEGORIES).optional(),
  color: z.string().max(40).optional(),
  imei: serialField,
  reportedProblem: z
    .string()
    .min(1, { error: "validations.describe_problem" })
    .max(2000),
  conditionNotes: z.string().max(2000).optional(),
  deviceUnlockCode: z.string().max(64).optional(),
  accessories: z.array(z.string().max(500)).max(12).optional(),
  intakeChecklist: z
    .record(z.string(), z.enum(["ok", "fail"]).nullable())
    .optional(),
  // Signature canvas PNG data URL — ~50-150KB typical, cap well above.
  intakeSignatureDataUrl: z
    .string()
    .regex(SIGNATURE_DATA_URL_RE, "validations.invalid_signature")
    .max(600_000)
    .optional(),
  // Remote signing: the session token whose frozen document must match this
  // ficha — a drifted form means the customer signed something else.
  signatureSessionToken: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  // Obsoleto: mantido só para compatibilidade com clientes antigos e a app
  // Android. O servidor ignora-o sempre — o texto legal é resolvido das
  // definições da loja no servidor antes de assinar.
  intakeTermsText: z
    .string()
    .max(4000)
    .optional()
    .describe("Obsoleto: ignorado pelo servidor"),
  intakeLocale: z.string().max(10).optional(),
  intakeTermsVersion: z.number().int().min(1).optional(),
  // Optional — many shops only price a repair after diagnosis. Omitted/null
  // means "por orçamentar" (not yet quoted).
  estimatedCost: z
    .number()
    .min(0, { error: "validations.valid_cost" })
    .max(99_999_999.99, { error: "validations.valid_cost" })
    .nullable()
    .optional(),
  // Raw datetime-local string ("YYYY-MM-DDTHH:mm") — the intake document
  // hashes it verbatim, so it must not be coerced into a tz-shifted Date here.
  estimatedDate: z.string().max(40).optional(),
  depositAmount: z
    .number()
    .min(0, { error: "validations.valid_deposit" })
    .max(99_999_999.99)
    .optional(),
  hasLoanerDevice: z.boolean().optional(),
  // 360 fits describeLoanerDevice()'s worst case from valid fleet fields.
  loanerNote: z.string().max(360).optional(),
  // Shop fleet unit handed out — loanerNote stays the printable text.
  loanerDeviceId: opaqueIdSchema.optional(),
  technicianId: opaqueIdSchema.optional(),
  isUrgent: z.boolean().optional(),
  isWarrantyReturn: z.boolean().optional(),
  warrantyForJobId: z.string().max(64).optional(),
  repairs: z.array(intakeRepairItemSchema).optional(),
});

export type CreateJobInput = z.infer<typeof createJobSchema>;

export const updateJobSchema = z.object({
  reportedProblem: z.string().min(1).max(2000).optional(),
  conditionNotes: z.string().max(2000).optional(),
  estimatedCost: z.number().min(0).max(99_999_999.99).nullable().optional(),
  estimatedDate: z.coerce.date().nullable().optional(),
  depositAmount: z.number().min(0).max(99_999_999.99).nullable().optional(),
  hasLoanerDevice: z.boolean().optional(),
  loanerNote: z.string().max(360).nullable().optional(),
  loanerDeviceId: opaqueIdSchema.nullable().optional(),
  technicianId: opaqueIdSchema.nullable().optional(),
  isUrgent: z.boolean().optional(),
  color: z.string().max(40).optional(),
  imei: serialField,
  deviceUnlockCode: z.string().max(64).nullable().optional(),
  accessories: z.array(z.string().max(500)).max(12).optional(),
  intakeChecklist: z
    .record(z.string(), z.enum(["ok", "fail"]).nullable())
    .nullable()
    .optional(),
});

export const transitionStatusSchema = z
  .object({
    status: z.enum([
      JobStatus.INTAKE,
      JobStatus.WAITING_FOR_PARTS,
      JobStatus.IN_REPAIR,
      JobStatus.ON_HOLD,
      JobStatus.DONE,
      JobStatus.DELIVERED,
      JobStatus.RETURNED,
      JobStatus.CANCELLED,
    ]),
    reason: z.string().trim().max(500).optional(),
    actualLaborHours: z.number().positive().optional().nullable(),
    // Delivery confirmation: the loaned unit physically came back now.
    loanerReturned: z.boolean().optional(),
    // Optional payment collected at handover — recorded in the same
    // transaction as the DELIVERED transition, so a refused delivery can
    // never leave an orphaned payment behind.
    payment: addPaymentSchema.pick({ amount: true, method: true }).optional(),
    qcChecklist: z
      .record(z.string(), z.enum(["ok", "fail"]).nullable())
      .optional(),
  })
  .superRefine((val, ctx) => {
    const requiresReason =
      val.status === JobStatus.CANCELLED || val.status === JobStatus.ON_HOLD;
    if (requiresReason && (!val.reason || val.reason.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reason"],
        message: "validations.reason_required",
      });
    }

    if (
      val.status === JobStatus.DONE &&
      (val.actualLaborHours === undefined || val.actualLaborHours === null)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["actualLaborHours"],
        message: "validations.labor_hours_required",
      });
    }

    if (val.status === JobStatus.DONE) {
      const missing = QC_CHECK_ITEMS.some(
        (item) =>
          val.qcChecklist?.[item] === undefined ||
          val.qcChecklist?.[item] === null
      );
      if (missing) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["qcChecklist"],
          message: "validations.qc_checklist_required",
        });
      }
    }
  });

export const addJobPartSchema = z.object({
  partId: z.string().optional(),
  partName: z.string().min(1).max(120),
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
  unitPrice: z.number().min(0).max(99_999_999.99),
  quantity: z.number().int().min(1).max(10_000).default(1),
  supplier: z.string().max(120).optional(),
  isAccessory: z.boolean().optional(),
});

export const addJobRepairSchema = z.object({
  repairId: z.string().optional(),
  repairName: z.string().min(1).max(120),
  category: z.enum(repairCategoryValues),
  price: z.number().min(0).max(99_999_999.99),
});

export const addJobNoteSchema = z.object({
  content: z.string().min(1).max(2000),
  isCustomerVisible: z.boolean().default(false),
});

export const addWaitingPartSchema = z.object({
  expectedAt: z.string().datetime({ offset: true }).optional(),
  partName: z.string().min(1).max(120),
  supplier: z.string().max(120).optional(),
});

export const jobListQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(jobStatusValues).optional(),
  technicianId: z.string().optional(),
  search: z.string().max(100).optional(),
  imei: serialField,
});

export type UpdateJobInput = z.infer<typeof updateJobSchema>;
export type TransitionStatusInput = z.infer<typeof transitionStatusSchema>;
export const issueInvoiceSchema = z.object({
  discount: z
    .discriminatedUnion("valueType", [
      z.object({
        valueType: z.literal("percentage"),
        value: z.number().positive().max(100),
      }),
      z.object({
        valueType: z.literal("absolute"),
        value: z.number().positive().max(99_999_999.99),
      }),
    ])
    .optional(),
});

export type IssueInvoiceInput = z.infer<typeof issueInvoiceSchema>;

export type AddJobPartInput = z.infer<typeof addJobPartSchema>;
export type AddJobRepairInput = z.infer<typeof addJobRepairSchema>;
export type AddJobNoteInput = z.infer<typeof addJobNoteSchema>;
export type AddWaitingPartInput = z.infer<typeof addWaitingPartSchema>;
export type JobListQueryInput = z.infer<typeof jobListQuerySchema>;
export type IntakeRepairItem = z.infer<typeof intakeRepairItemSchema>;
