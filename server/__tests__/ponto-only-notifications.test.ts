import { beforeEach, describe, expect, it, vi } from "vitest";
import { getInAppNotifications } from "../services/notification-inapp.service.js";
import { getOutboxLogs } from "../services/notification-outbox.service.js";

// Em ponto_only as listagens de notificações só podem devolver registos
// ponto_* — os legados de reparações (destinatários, mensagens, jobs)
// ficam invisíveis como no resto da API de oficina.

const inAppFindMany = vi.fn().mockResolvedValue([]);
const inAppCount = vi.fn().mockResolvedValue(0);
const outboxFindMany = vi.fn().mockResolvedValue([]);

vi.mock("../repositories/notification.repository.js", () => ({
  countInAppNotifications: (...args: unknown[]) => inAppCount(...args),
  deleteManyInAppNotifications: vi.fn(),
  findFirstInAppNotification: vi.fn(),
  findManyInAppNotifications: (...args: unknown[]) => inAppFindMany(...args),
  updateInAppNotification: vi.fn(),
  updateManyInAppNotifications: vi.fn(),
  findManyOutboxEntries: (...args: unknown[]) => outboxFindMany(...args),
  updateOutboxEntry: vi.fn(),
}));

vi.mock("../utils/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

describe("ponto_only — filtro das listagens de notificações", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("in-app sem prefixo não restringe o tipo", async () => {
    await getInAppNotifications({} as never, "u1");
    const where = inAppFindMany.mock.calls[0][1] as Record<string, unknown>;
    expect(where.type).toBeUndefined();
  });

  it("in-app com prefixo ponto_ restringe listagem e contagem", async () => {
    await getInAppNotifications({} as never, "u1", "all", 50, "ponto_");
    const where = inAppFindMany.mock.calls[0][1] as {
      type?: { startsWith: string };
    };
    expect(where.type?.startsWith).toBe("ponto_");
    const countWhere = inAppCount.mock.calls[0][1] as {
      type?: { startsWith: string };
    };
    expect(countWhere.type?.startsWith).toBe("ponto_");
  });

  it("outbox com prefixo ponto_ restringe o templateName", async () => {
    await getOutboxLogs({} as never, 50, "ponto_");
    const where = outboxFindMany.mock.calls[0][1] as {
      templateName?: { startsWith: string };
    };
    expect(where.templateName?.startsWith).toBe("ponto_");
  });

  it("outbox sem prefixo não restringe nada", async () => {
    await getOutboxLogs({} as never);
    const where = outboxFindMany.mock.calls[0][1] as Record<string, unknown>;
    expect(where.templateName).toBeUndefined();
  });
});
