import { PaymentMethod } from "@shared/constants";
import { z } from "zod";

/** Pedido de nota de crédito: seleção de linhas do documento original por
 * posição e quantidade, motivo e se os artigos voltam ao stock. Valores
 * fiscais nunca entram no pedido — derivam sempre do original. */
export const createCreditNoteSchema = z
  .object({
    lines: z
      .array(
        z.object({
          lineIndex: z.number().int().min(0).max(199),
          quantity: z.number().int().min(1).max(1_000_000),
        })
      )
      .min(1)
      .max(200),
    reason: z.string().trim().min(1).max(200),
    refundMethod: z
      .enum([
        PaymentMethod.CASH,
        PaymentMethod.CARD,
        PaymentMethod.TRANSFER,
        PaymentMethod.MB_WAY,
        PaymentMethod.MULTIBANCO,
        PaymentMethod.OTHER,
      ])
      .optional(),
    returnStock: z.boolean(),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<number>();
    for (const [index, line] of value.lines.entries()) {
      if (seen.has(line.lineIndex)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "validations.credit_note_duplicate_line",
          path: ["lines", index, "lineIndex"],
        });
      }
      seen.add(line.lineIndex);
    }
  });

export type CreateCreditNoteSchemaInput = z.infer<
  typeof createCreditNoteSchema
>;
