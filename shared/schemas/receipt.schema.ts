import { z } from "zod";
import { opaqueIdSchema } from "./id.schema";

export const jobIdParamSchema = z.object({
  id: opaqueIdSchema,
});

export type JobIdParamInput = z.infer<typeof jobIdParamSchema>;

/** Escolha explícita e opcional da língua documental numa impressão.
 *  Ausente mantém o comportamento atual: país da loja. */
export const documentLocaleQuerySchema = z.object({
  locale: z.enum(["pt", "en", "es", "fr"]).optional(),
});

export type DocumentLocaleQueryInput = z.infer<
  typeof documentLocaleQuerySchema
>;
