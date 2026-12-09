import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { inboxRoutes } from "../routes/inbox.js";

const mockSendApprovedDraft = vi.hoisted(() => vi.fn());

vi.mock("../services/staff-inbox-tools.js", () => ({
  reconcileStaleSending: vi.fn(async () => false),
  runStaffInboxTool: vi.fn(),
  STALE_SENDING_MS: 60_000,
  sendApprovedDraft: (...args: unknown[]) => mockSendApprovedDraft(...args),
}));

interface FakeDraft {
  approvedAt: Date | null;
  approvedById: string | null;
  conversationId: string;
  createdById: string;
  id: string;
  idempotencyKey?: string;
  status: string;
  text: string;
  updatedAt: Date;
}

function uniqueViolation() {
  const err = new Error("unique constraint failed");
  (err as { code?: string }).code = "P2002";
  return err;
}

function makeFakePrisma(options?: { hideFirstKeyLookup?: boolean }) {
  const drafts = new Map<string, FakeDraft>();
  let seq = 0;
  let keyLookups = 0;
  const prisma = {
    inboxConversation: {
      findUnique: vi.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === "conv-1" ? { id: "conv-1" } : null)
      ),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    inboxDraft: {
      create: vi.fn(({ data }: { data: Omit<FakeDraft, "id"> }) => {
        if (
          data.idempotencyKey &&
          [...drafts.values()].some(
            (draft) => draft.idempotencyKey === data.idempotencyKey
          )
        ) {
          return Promise.reject(uniqueViolation());
        }
        seq += 1;
        const draft: FakeDraft = {
          id: `draft-${seq}`,
          ...data,
          updatedAt: new Date(),
        };
        drafts.set(draft.id, draft);
        return Promise.resolve({ id: draft.id });
      }),
      findUnique: vi.fn(
        ({ where }: { where: { id?: string; idempotencyKey?: string } }) => {
          if (where.id) {
            return Promise.resolve(drafts.get(where.id) ?? null);
          }
          if (where.idempotencyKey) {
            keyLookups += 1;
            if (options?.hideFirstKeyLookup && keyLookups === 1) {
              return Promise.resolve(null);
            }
            return Promise.resolve(
              [...drafts.values()].find(
                (draft) => draft.idempotencyKey === where.idempotencyKey
              ) ?? null
            );
          }
          return Promise.resolve(null);
        }
      ),
    },
    shopSettings: {
      findUnique: vi.fn(async () => ({
        cloudEntitlements: ["ai-inbox"],
        cloudSyncedAt: new Date(),
        id: "default",
      })),
    },
  };
  return { drafts, prisma };
}

async function buildApp(prisma: unknown) {
  const app = Fastify();
  app.decorate("prisma", prisma as never);
  app.decorate("auth", {
    api: {
      userHasPermission: vi.fn(async () => ({ success: true })),
    },
  } as never);
  app.addHook("onRequest", (req, _reply, done) => {
    req.user = { id: "u-1", role: "OWNER" } as never;
    req.locale = "pt";
    done();
  });
  await app.register(inboxRoutes, { prefix: "/inbox" });
  await app.ready();
  return app;
}

describe("inbox staff reply idempotency", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("a mesma chave cria um só rascunho e não reenvia o que já saiu", async () => {
    const { drafts, prisma } = makeFakePrisma();
    mockSendApprovedDraft.mockImplementation(
      async (
        _prisma: unknown,
        _log: unknown,
        draftId: string,
        _userId: string,
        _direct: boolean,
        _signal: unknown,
        beforeTransport?: () => Promise<void>
      ) => {
        await beforeTransport?.();
        const draft = drafts.get(draftId);
        if (draft) {
          draft.status = "SENT";
        }
        return { result: { enviado: true } };
      }
    );
    const app = await buildApp(prisma);
    const payload = {
      idempotencyKey: "browser-key-1",
      texto: "Resposta ao cliente",
    };

    const first = await app.inject({
      method: "POST",
      payload,
      url: "/inbox/conversations/conv-1/reply",
    });
    const second = await app.inject({
      method: "POST",
      payload,
      url: "/inbox/conversations/conv-1/reply",
    });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(drafts.size).toBe(1);
    expect(
      (prisma.inboxDraft.create as ReturnType<typeof vi.fn>).mock.calls
    ).toHaveLength(1);
    expect(mockSendApprovedDraft).toHaveBeenCalledTimes(1);
    expect(prisma.inboxConversation.updateMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    false,
    true,
  ])("SENDING devolve 202 até a recuperação confirmar o envio (corrida unique: %s)", async (hideFirstKeyLookup) => {
    const { drafts, prisma } = makeFakePrisma({ hideFirstKeyLookup });
    const payload = {
      idempotencyKey: "browser-key-recovery",
      texto: "Resposta ao cliente",
    };
    const draft = {
      approvedAt: new Date(),
      approvedById: "u-1",
      conversationId: "conv-1",
      createdById: "u-1",
      id: "draft-recovery",
      idempotencyKey: payload.idempotencyKey,
      status: "SENDING",
      text: payload.texto,
      updatedAt: new Date(),
    };
    drafts.set(draft.id, draft);
    mockSendApprovedDraft
      .mockResolvedValueOnce({ error: "rascunho já está a ser enviado" })
      .mockImplementationOnce(() => {
        draft.status = "SENT";
        return Promise.resolve({ result: { ja_enviado: true } });
      });
    const app = await buildApp(prisma);
    const send = () =>
      app.inject({
        method: "POST",
        payload,
        url: "/inbox/conversations/conv-1/reply",
      });

    const pending = await send();
    expect(pending.statusCode).toBe(202);
    expect(pending.json()).toEqual({ ok: false, status: "SENDING" });

    const recovered = await send();
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toEqual({ ok: true });
    expect(drafts.size).toBe(1);
    expect(mockSendApprovedDraft).toHaveBeenCalledTimes(2);
    expect(prisma.inboxConversation.updateMany).not.toHaveBeenCalled();
    expect(mockSendApprovedDraft).toHaveBeenLastCalledWith(
      prisma,
      expect.anything(),
      draft.id,
      "u-1",
      false,
      undefined,
      expect.any(Function)
    );
  });

  it("uma corrida perdida na unique retoma o rascunho já criado", async () => {
    const { drafts, prisma } = makeFakePrisma({ hideFirstKeyLookup: true });
    drafts.set("draft-existing", {
      approvedAt: new Date(),
      approvedById: "u-1",
      conversationId: "conv-1",
      createdById: "u-1",
      id: "draft-existing",
      idempotencyKey: "browser-key-race",
      status: "PENDING",
      text: "Resposta ao cliente",
      updatedAt: new Date(),
    });
    mockSendApprovedDraft.mockImplementation(
      async (
        _prisma: unknown,
        _log: unknown,
        _draftId: string,
        _userId: string,
        _direct: boolean,
        _signal: unknown,
        beforeTransport?: () => Promise<void>
      ) => {
        await beforeTransport?.();
        return { result: { enviado: true } };
      }
    );
    const app = await buildApp(prisma);

    const res = await app.inject({
      method: "POST",
      payload: {
        idempotencyKey: "browser-key-race",
        texto: "Resposta ao cliente",
      },
      url: "/inbox/conversations/conv-1/reply",
    });

    expect(res.statusCode).toBe(200);
    expect(drafts.size).toBe(1);
    expect(prisma.inboxConversation.updateMany).toHaveBeenCalledTimes(1);
    expect(mockSendApprovedDraft).toHaveBeenCalledWith(
      prisma,
      expect.anything(),
      "draft-existing",
      "u-1",
      false,
      undefined,
      expect.any(Function)
    );
  });

  it("chave SENT, SENDING ativa ou em conflito não faz takeover", async () => {
    const { drafts, prisma } = makeFakePrisma();
    const base = {
      approvedAt: new Date(),
      approvedById: "u-1",
      conversationId: "conv-1",
      createdById: "u-1",
      updatedAt: new Date(),
    };
    drafts.set("draft-sent", {
      ...base,
      id: "draft-sent",
      idempotencyKey: "browser-key-sent",
      status: "SENT",
      text: "Resposta ao cliente",
    });
    drafts.set("draft-sending", {
      ...base,
      id: "draft-sending",
      idempotencyKey: "browser-key-sending",
      status: "SENDING",
      text: "Resposta ao cliente",
    });
    drafts.set("draft-other-text", {
      ...base,
      id: "draft-other-text",
      idempotencyKey: "browser-key-other-text",
      status: "SENT",
      text: "Outra resposta",
    });
    mockSendApprovedDraft.mockResolvedValue({
      error: "rascunho já está a ser enviado",
    });
    const app = await buildApp(prisma);
    const post = (idempotencyKey: string) =>
      app.inject({
        method: "POST",
        payload: { idempotencyKey, texto: "Resposta ao cliente" },
        url: "/inbox/conversations/conv-1/reply",
      });

    expect((await post("browser-key-sent")).statusCode).toBe(200);
    expect((await post("browser-key-sending")).statusCode).toBe(202);
    expect((await post("browser-key-other-text")).statusCode).toBe(409);
    expect(prisma.inboxConversation.updateMany).not.toHaveBeenCalled();
    expect(mockSendApprovedDraft).toHaveBeenCalledTimes(1);
  });

  it("SENDING obsoleto faz takeover antes da recuperação", async () => {
    const { drafts, prisma } = makeFakePrisma();
    const payload = {
      idempotencyKey: "browser-key-stale",
      texto: "Resposta ao cliente",
    };
    drafts.set("draft-stale", {
      approvedAt: new Date(),
      approvedById: "u-1",
      conversationId: "conv-1",
      createdById: "u-1",
      id: "draft-stale",
      idempotencyKey: payload.idempotencyKey,
      status: "SENDING",
      text: payload.texto,
      updatedAt: new Date(Date.now() - 61_000),
    });
    mockSendApprovedDraft.mockImplementation(
      async (
        _prisma: unknown,
        _log: unknown,
        _draftId: string,
        _userId: string,
        _direct: boolean,
        _signal: unknown,
        beforeTransport?: () => Promise<void>
      ) => {
        await beforeTransport?.();
        return { result: { enviado: true } };
      }
    );
    const app = await buildApp(prisma);

    const res = await app.inject({
      method: "POST",
      payload,
      url: "/inbox/conversations/conv-1/reply",
    });

    expect(res.statusCode).toBe(200);
    expect(prisma.inboxConversation.updateMany).toHaveBeenCalledTimes(1);
    expect(mockSendApprovedDraft).toHaveBeenCalledWith(
      prisma,
      expect.anything(),
      "draft-stale",
      "u-1",
      false,
      undefined,
      expect.any(Function)
    );
  });
});
