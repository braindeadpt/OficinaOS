import { Role, type RoleType } from "@shared/constants/roles";
import { AppError } from "@shared/errors/app-error.js";
import {
  activityListQuerySchema,
  createUserSchema,
  resetPasswordSchema,
  toggleUserStatusSchema,
  updateProfileSchema,
  userIdParamSchema,
  userListQuerySchema,
} from "@shared/schemas/auth.schema";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { assertNotDemoMode } from "../lib/demo.js";
import { requirePermission } from "../middlewares/rbac.js";
import { deleteAvatar, uploadAvatar } from "../services/avatar.service.js";
import { pushPontoCloudConfig } from "../services/ponto/config-sync.js";
import {
  createUser as createUserSvc,
  getActivity,
  getById,
  getSessions,
  getStats,
  list as listUsers,
  resetPassword as resetPasswordSvc,
  revokeSession as revokeSessionSvc,
  toggleStatus as toggleStatusSvc,
  updateUserProfileService,
} from "../services/user.service.js";
import { getRole, getSessionId, getUserId } from "../utils/request.js";
import {
  resolveValidationMessage,
  resolveZodErrors,
} from "../utils/resolve-validation-messages.js";

const PONTO_CLOUD_USER_FIELDS = [
  "externalWork",
  "phoneE164",
  "pontoEnabled",
  "pontoSmsAllowed",
] as const;

// Configuração de staff que um utilizador não pode mudar a si mesmo
// (mesma lógica dos campos PONTO_CLOUD_USER_FIELDS, mas inclui campos
// locais como os dias de teletrabalho).

function touchesPontoCloudStaff(
  data: Partial<Record<(typeof PONTO_CLOUD_USER_FIELDS)[number], unknown>>
): boolean {
  return PONTO_CLOUD_USER_FIELDS.some((field) => data[field] !== undefined);
}

// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const usersRoutes: FastifyPluginAsync = async (app) => {
  async function canViewLaborCost(request: FastifyRequest): Promise<boolean> {
    const result = await app.auth.api.userHasPermission({
      body: {
        role: getRole(request),
        permissions: { parts: ["viewCost"] },
      },
    });
    return result.success;
  }

  function stripLaborCost<T extends Record<string, unknown>>(
    user: T,
    allowed: boolean
  ) {
    if (allowed) {
      return user;
    }
    const { laborCostPerHour: _laborCostPerHour, ...rest } = user;
    return rest;
  }

  async function assertCanWriteLaborCost(
    request: FastifyRequest,
    data: { laborCostPerHour?: unknown }
  ): Promise<void> {
    if (data.laborCostPerHour === undefined) {
      return;
    }
    const [manage, viewCost] = await Promise.all([
      app.auth.api.userHasPermission({
        body: { role: getRole(request), permissions: { user: ["update"] } },
      }),
      canViewLaborCost(request),
    ]);
    if (!(manage.success && viewCost)) {
      throw new AppError("FORBIDDEN");
    }
  }

  function syncPontoCloudStaff(request: FastifyRequest): void {
    // Best-effort e fora da resposta — a conta local é a autoridade e uma
    // Cloud em baixo nunca pode impedir criar/editar/desativar utilizadores.
    pushPontoCloudConfig(app.prisma, request.log).catch(() => null);
  }

  async function canAccessUser(
    requestingUser: { id: string; role: string } | null,
    targetId: string,
    permission: Record<string, string[]>
  ): Promise<boolean> {
    if (!requestingUser) {
      return false;
    }
    if (requestingUser.id === targetId) {
      return true;
    }
    const result = await app.auth.api.userHasPermission({
      body: {
        role: requestingUser.role as RoleType,
        permissions: permission,
      },
    });
    return result.success;
  }

  app.get(
    "/",
    {
      schema: {
        tags: ["users"],
        summary: "List users",
        querystring: { type: "object", additionalProperties: true },
      },
      preHandler: [requirePermission({ user: ["list"] })],
    },
    async (request, reply) => {
      const parsed = userListQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            request.locale
          ),
        });
      }
      // Owners manage accounts and need the full row. Everyone else only
      // needs a picker (assignee/technician), so return the minimal DTO.
      const result = await listUsers(
        app.prisma,
        parsed.data,
        getRole(request) !== Role.OWNER
      );
      const allowed = await canViewLaborCost(request);
      return reply.send({
        ...result,
        users: result.users.map((user) => stripLaborCost(user, allowed)),
      });
    }
  );

  app.get(
    "/:id",
    {
      schema: {
        tags: ["users"],
        summary: "Get user by ID",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
      preHandler: [requirePermission({ user: ["get"] })],
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      // Tal como na listagem: não-OWNER recebe a projeção sem campos do
      // livro de ponto (telefone, horário, flags são dados do OWNER).
      const user = await getById(
        app.prisma,
        id,
        getRole(request) !== Role.OWNER // nonOwner → sem campos de ponto
      );
      return reply.send(
        stripLaborCost(
          user as Record<string, unknown>,
          await canViewLaborCost(request)
        )
      );
    }
  );

  app.post(
    "/",
    {
      schema: {
        tags: ["users"],
        summary: "Create user",
        body: { type: "object", additionalProperties: true },
      },
      preHandler: [requirePermission({ user: ["create"] })],
      // User creation is the only 10/min endpoint in this family — the
      // central map's prefix match would cap GETs too, so the budget
      // lives on the route itself.
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      // Defense in depth — the global demo guard already rejects this,
      // but a bypass must never turn into a created user.
      assertNotDemoMode();
      const parsed = createUserSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            request.locale
          ),
        });
      }

      await assertCanWriteLaborCost(request, parsed.data);
      const user = await createUserSvc(
        app.prisma,
        {
          createUser: (args: unknown) =>
            app.auth.api.createUser(
              args as Parameters<typeof app.auth.api.createUser>[0]
            ),
        },
        request.headers as unknown as Headers,
        parsed.data,
        getUserId(request),
        getRole(request)
      );
      if (touchesPontoCloudStaff(parsed.data)) {
        syncPontoCloudStaff(request);
      }

      return reply
        .status(201)
        .send(
          stripLaborCost(
            user as Record<string, unknown>,
            await canViewLaborCost(request)
          )
        );
    }
  );

  app.patch(
    "/:id/status",
    {
      schema: {
        tags: ["users"],
        summary: "Toggle user active status",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        body: { type: "object", additionalProperties: true },
      },
      preHandler: [requirePermission({ user: ["update"] })],
    },
    async (request, reply) => {
      assertNotDemoMode();
      const { id } = request.params as { id: string };
      const parsed = toggleUserStatusSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            request.locale
          ),
        });
      }
      const { isActive } = parsed.data;

      if (id === getUserId(request) && !isActive) {
        throw new AppError("CANNOT_DEACTIVATE_OWN");
      }

      const user = await toggleStatusSvc(
        app.prisma,
        id,
        isActive,
        getRole(request)
      );
      // Ativar/desativar entra diretamente no filtro da escala (isActive)
      // mesmo quando mais nenhum campo do utilizador mudou.
      syncPontoCloudStaff(request);
      return reply.send(
        stripLaborCost(
          user as Record<string, unknown>,
          await canViewLaborCost(request)
        )
      );
    }
  );

  app.post(
    "/:id/reset-password",
    {
      schema: {
        tags: ["users"],
        summary: "Reset user password",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        body: { type: "object", additionalProperties: true },
      },
      preHandler: [requirePermission({ user: ["update"] })],
    },
    async (request, reply) => {
      assertNotDemoMode();
      const { id } = request.params as { id: string };
      const parsed = resetPasswordSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            request.locale
          ),
        });
      }

      await resetPasswordSvc(
        app.prisma,
        id,
        parsed.data.password,
        getUserId(request),
        getRole(request)
      );
      return reply.send({ success: true });
    }
  );

  app.patch(
    "/:id",
    {
      schema: {
        tags: ["users"],
        summary: "Update user profile",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        body: { type: "object", additionalProperties: true },
      },
    },
    async (request, reply) => {
      assertNotDemoMode();
      const { id } = request.params as { id: string };

      if (!(await canAccessUser(request.user, id, { user: ["update"] }))) {
        throw new AppError("FORBIDDEN");
      }

      const parsed = updateProfileSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            request.locale
          ),
        });
      }

      // Campos do livro de ponto são configuração de staff (gestão), não
      // self-service: um técnico a editar o próprio perfil não pode ligar
      // pontoEnabled/externalWork/pontoSmsAllowed a si mesmo — externalWork
      // auto-aprova registos e smsAllowed abre o canal SMS.
      await assertCanWriteLaborCost(request, parsed.data);
      let profileData = parsed.data;
      if (getUserId(request) === id) {
        const canManage = await app.auth.api.userHasPermission({
          body: {
            role: getRole(request),
            permissions: { user: ["update"] },
          },
        });
        if (!canManage?.success) {
          const {
            phoneE164: _p1,
            pontoEnabled: _p2,
            externalWork: _p3,
            pontoSmsAllowed: _p4,
            pontoScheduleStart: _p5,
            pontoScheduleEnd: _p6,
            pontoScheduleExempt: _p7,
            pontoTeleworkDays: _p8,
            ...rest
          } = parsed.data;
          profileData = rest;
        }
      }

      const updated = await updateUserProfileService(
        app.prisma,
        id,
        profileData
      );
      if (touchesPontoCloudStaff(profileData)) {
        syncPontoCloudStaff(request);
      }
      return reply.send(
        stripLaborCost(updated, await canViewLaborCost(request))
      );
    }
  );

  app.get(
    "/:id/activity",
    {
      schema: {
        tags: ["users"],
        summary: "Get user activity log",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        querystring: { type: "object", additionalProperties: true },
      },
    },
    async (request, reply) => {
      const paramParsed = userIdParamSchema.safeParse(
        (request.params as { id: string }).id
      );
      if (!paramParsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: paramParsed.error
            .flatten()
            .formErrors.map((m) => resolveValidationMessage(m, request.locale)),
        });
      }
      const id = paramParsed.data;
      const queryParsed = activityListQuerySchema.safeParse(request.query);
      if (!queryParsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            queryParsed.error.flatten().fieldErrors,
            request.locale
          ),
        });
      }

      if (!(await canAccessUser(request.user, id, { user: ["list"] }))) {
        throw new AppError("FORBIDDEN");
      }

      const result = await getActivity(app.prisma, id, queryParsed.data);
      if (await canViewLaborCost(request)) {
        return reply.send(result);
      }
      return reply.send({
        ...result,
        items: result.items.map((item) =>
          item.action === "COST_UPDATED"
            ? { ...item, fromValue: null, toValue: null }
            : item
        ),
      });
    }
  );

  app.get(
    "/:id/stats",
    {
      schema: {
        tags: ["users"],
        summary: "Get user stats",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      if (!(await canAccessUser(request.user, id, { user: ["list"] }))) {
        throw new AppError("FORBIDDEN");
      }

      const result = await getStats(app.prisma, id);
      return reply.send(result);
    }
  );

  app.get(
    "/:id/sessions",
    {
      schema: {
        tags: ["users"],
        summary: "List user sessions",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      if (!(await canAccessUser(request.user, id, { session: ["list"] }))) {
        throw new AppError("FORBIDDEN");
      }

      const result = await getSessions(app.prisma, id, getSessionId(request));
      return reply.send(result);
    }
  );

  app.delete(
    "/:id/sessions/:sessionId",
    {
      schema: {
        tags: ["users"],
        summary: "Revoke user session",
        params: {
          type: "object",
          properties: { id: { type: "string" }, sessionId: { type: "string" } },
          required: ["id", "sessionId"],
        },
      },
    },
    async (request, reply) => {
      assertNotDemoMode();
      const { id, sessionId } = request.params as {
        id: string;
        sessionId: string;
      };

      if (!(await canAccessUser(request.user, id, { session: ["revoke"] }))) {
        throw new AppError("FORBIDDEN");
      }

      await revokeSessionSvc(app.prisma, id, sessionId, getSessionId(request));
      return reply.send({ success: true });
    }
  );

  app.post(
    "/:id/avatar",
    {
      schema: {
        tags: ["users"],
        summary: "Upload user avatar",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        consumes: ["multipart/form-data"],
      },
    },
    async (request, reply) => {
      assertNotDemoMode();
      const { id } = request.params as { id: string };

      if (getUserId(request) !== id) {
        throw new AppError("AVATAR_NOT_OWN");
      }

      const data = await request.file();
      if (!data) {
        throw new AppError("NO_FILE_UPLOADED");
      }

      const result = await uploadAvatar(app.prisma, id, data);
      if (!result) {
        throw new AppError("USER_NOT_FOUND");
      }
      if ("error" in result && result.error) {
        throw new AppError(result.error);
      }

      return reply.send(result);
    }
  );

  app.delete(
    "/:id/avatar",
    {
      schema: {
        tags: ["users"],
        summary: "Delete user avatar",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    },
    async (request, reply) => {
      assertNotDemoMode();
      const { id } = request.params as { id: string };

      if (getUserId(request) !== id) {
        throw new AppError("AVATAR_NOT_OWN");
      }

      const result = await deleteAvatar(app.prisma, id);
      if (!result) {
        throw new AppError("USER_NOT_FOUND");
      }

      return reply.send(result);
    }
  );
};
