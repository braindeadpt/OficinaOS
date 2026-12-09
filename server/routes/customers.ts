import { AppError } from "@shared/errors/app-error.js";
import {
  createCustomerSchema,
  customerIdParamSchema,
  customerListQuerySchema,
  customerSearchQuerySchema,
  updateCustomerSchema,
} from "@shared/schemas/customer.schema";
import type { FastifyPluginAsync } from "fastify";
import { requirePermission } from "../middlewares/rbac.js";
import {
  findDuplicateGroups,
  mergeCustomers,
  previewMerge,
} from "../services/customer-duplicates.service.js";
import {
  create as createCustomer,
  getById,
  list as listCustomers,
  search as searchCustomers,
  update as updateCustomer,
} from "../services/customers.service.js";
import {
  canViewCustomerPersonalData,
  projectCustomerPersonalData,
} from "../utils/customer-personal-data.js";
import { getRole } from "../utils/request.js";
import { resolveZodErrors } from "../utils/resolve-validation-messages.js";

const NOTES_FINGERPRINT_RE = /^[a-f0-9]{64}$/;

// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const customersRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", requirePermission({ customers: ["view"] }));

  // Possíveis duplicados por número normalizado E.164 (issue #77) —
  // relatório informativo; a junção é manual, par a par, com auditoria.
  app.get(
    "/duplicates",
    {
      schema: {
        tags: ["customers"],
        summary: "List possible duplicate customers by normalized phone",
      },
    },
    async (_req, reply) => {
      const groups = await findDuplicateGroups(app.prisma);
      return reply.send({ groups });
    }
  );

  app.post(
    "/merge/preview",
    {
      // Leitura: quem vê clientes pode comparar o par; gravar a junção
      // continua atrás de customers:edit.
      preHandler: [requirePermission({ customers: ["view"] })],
      schema: {
        tags: ["customers"],
        summary: "Preview a pairwise customer merge",
        body: { type: "object", additionalProperties: true },
      },
    },
    async (req, reply) => {
      const body = req.body as { keepId?: string; mergedId?: string };
      if (!(body.keepId && body.mergedId)) {
        throw new AppError("VALIDATION_ERROR", {
          message: "keepId e mergedId são obrigatórios",
        });
      }
      const preview = await previewMerge(
        app.prisma,
        body.keepId,
        body.mergedId
      );
      return reply.send(
        projectCustomerPersonalData(
          preview,
          await canViewCustomerPersonalData(req)
        )
      );
    }
  );

  app.post(
    "/merge",
    {
      preHandler: [requirePermission({ customers: ["edit"] })],
      schema: {
        tags: ["customers"],
        summary: "Merge a duplicate customer pair, with audit",
        body: { type: "object", additionalProperties: true },
      },
    },
    async (req, reply) => {
      const body = req.body as {
        confirmConsent?: boolean;
        keepId?: string;
        mergedId?: string;
        notesFingerprint?: string;
      };
      if (!(body.keepId && body.mergedId)) {
        throw new AppError("VALIDATION_ERROR", {
          message: "keepId e mergedId são obrigatórios",
        });
      }
      if (
        typeof body.notesFingerprint !== "string" ||
        !NOTES_FINGERPRINT_RE.test(body.notesFingerprint)
      ) {
        throw new AppError("VALIDATION_ERROR", {
          message: "a confirmação exige uma pré-visualização atual das notas",
        });
      }
      if (!req.user) {
        throw new AppError("UNAUTHORIZED");
      }
      const result = await mergeCustomers(
        app.prisma,
        body.keepId,
        body.mergedId,
        req.user.id,
        {
          confirmConsent: body.confirmConsent === true,
          expectedNotesFingerprint: body.notesFingerprint,
        }
      );
      return reply.send(
        projectCustomerPersonalData(
          result,
          await canViewCustomerPersonalData(req)
        )
      );
    }
  );

  app.post(
    "/",
    {
      schema: {
        tags: ["customers"],
        summary: "Create customer",
        body: { type: "object", additionalProperties: true },
      },
      preHandler: [requirePermission({ customers: ["create"] })],
    },
    async (req, reply) => {
      const parsed = createCustomerSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      const [editPermission, canWritePersonalData] = await Promise.all([
        req.server.auth.api.userHasPermission({
          body: {
            role: getRole(req),
            permissions: { customers: ["edit"] },
          },
        }),
        canViewCustomerPersonalData(req),
      ]);
      const customer = await createCustomer(app.prisma, parsed.data, {
        canEditExisting: editPermission.success === true,
        canWritePersonalData,
      });
      return reply
        .status(201)
        .send(projectCustomerPersonalData(customer, canWritePersonalData));
    }
  );

  app.patch(
    "/:id",
    {
      schema: {
        tags: ["customers"],
        summary: "Update customer",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        body: { type: "object", additionalProperties: true },
      },
      preHandler: [requirePermission({ customers: ["edit"] })],
    },
    async (req, reply) => {
      const parsed = updateCustomerSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      const { id } = req.params as { id: string };
      const updated = await updateCustomer(app.prisma, id, parsed.data);
      if (!updated) {
        throw new AppError("CUSTOMER_NOT_FOUND");
      }
      return reply.send(
        projectCustomerPersonalData(
          updated,
          await canViewCustomerPersonalData(req)
        )
      );
    }
  );

  app.get(
    "/search",
    {
      schema: {
        tags: ["customers"],
        summary: "Search customers",
        querystring: { type: "object", additionalProperties: true },
      },
    },
    async (req, reply) => {
      const parsed = customerSearchQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      const results = await searchCustomers(app.prisma, parsed.data);
      return reply.send(results);
    }
  );

  app.get(
    "/:id",
    {
      schema: {
        tags: ["customers"],
        summary: "Get customer by ID",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = customerIdParamSchema.safeParse(id);
      if (!parsed.success) {
        throw new AppError("INVALID_CUSTOMER_ID");
      }
      const customer = await getById(app.prisma, id);
      if (!customer) {
        throw new AppError("CUSTOMER_NOT_FOUND");
      }
      return reply.send(
        projectCustomerPersonalData(
          customer,
          await canViewCustomerPersonalData(req)
        )
      );
    }
  );

  app.get(
    "/",
    {
      schema: {
        tags: ["customers"],
        summary: "List customers",
        querystring: { type: "object", additionalProperties: true },
      },
    },
    async (req, reply) => {
      const parsed = customerListQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      const result = await listCustomers(app.prisma, parsed.data);
      return reply.send(result);
    }
  );
};
