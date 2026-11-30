import {
  CashSessionStatus,
  Prisma,
  type PrismaClient,
} from "@generated/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeCashSession,
  getSessionForDay,
  reopenCashSession,
} from "../cash-session.service.js";

interface SessionRow {
  cashDivergence: unknown;
  closedAt: Date | null;
  closedBy: { id: string; name: string; username: string } | null;
  countedCash: unknown;
  countedNonCash: unknown;
  countedTotalCollected: unknown;
  day: Date;
  id: string;
  note: string | null;
  openedAt: Date;
  openedBy: { id: string; name: string; username: string };
  reopenCount: number;
  report: unknown;
  signatureDataUrl: string | null;
  status: CashSessionStatus;
  timezone: string;
}

function makeRow(over: Partial<SessionRow> = {}): SessionRow {
  return {
    closedAt: null,
    closedBy: null,
    countedCash: null,
    countedNonCash: null,
    countedTotalCollected: null,
    cashDivergence: null,
    day: new Date("2026-09-29T00:00:00.000Z"),
    id: "cs-1",
    note: null,
    openedAt: new Date("2026-09-29T10:00:00.000Z"),
    openedBy: { id: "u1", name: "Owner", username: "owner" },
    reopenCount: 0,
    report: {},
    signatureDataUrl: null,
    status: CashSessionStatus.OPEN,
    timezone: "UTC",
    ...over,
  };
}

function makePrisma(row: SessionRow | null) {
  return {
    cashSession: {
      create: vi.fn().mockImplementation(({ data }) =>
        Promise.resolve(
          makeRow({
            day: data.day,
            timezone: data.timezone,
            report: data.report,
          })
        )
      ),
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(row),
      update: vi.fn().mockImplementation(({ data }) => {
        const d = { ...data };
        if (d.reopenCount && typeof d.reopenCount === "object") {
          d.reopenCount = (row?.reopenCount ?? 0) + d.reopenCount.increment;
        }
        return Promise.resolve(
          makeRow({
            ...row,
            ...d,
            closedBy: d.closedById
              ? { id: d.closedById, name: "Owner", username: "owner" }
              : null,
          })
        );
      }),
    },
  } as unknown as any;
}

const ownerScope = { role: "OWNER", shopTz: "UTC", userId: "u1" } as any;
const NOW = new Date("2026-09-29T15:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("getSessionForDay", () => {
  it("returns the existing session without creating one", async () => {
    const prisma = makePrisma(makeRow());
    const dto = await getSessionForDay(
      prisma as unknown as PrismaClient,
      ownerScope,
      NOW
    );
    expect(dto.id).toBe("cs-1");
    expect(dto.status).toBe("OPEN");
    expect(prisma.cashSession.create).not.toHaveBeenCalled();
  });

  it("auto-opens a session on first access of the day", async () => {
    const prisma = makePrisma(null);
    const dto = await getSessionForDay(
      prisma as unknown as PrismaClient,
      ownerScope,
      NOW
    );
    expect(dto.status).toBe("OPEN");
    expect(prisma.cashSession.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          day: new Date("2026-09-29T00:00:00.000Z"),
          openedById: "u1",
          timezone: "UTC",
        }),
      })
    );
  });

  it("falls back to the winner's session on P2002 race", async () => {
    const prisma = makePrisma(null);
    const winner = makeRow({ id: "cs-winner" });
    (prisma.cashSession.create as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("unique constraint", {
          code: "P2002",
          clientVersion: "7.7.0",
        })
      )
      .mockResolvedValueOnce(undefined);
    (prisma.cashSession.findUnique as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(winner);

    const dto = await getSessionForDay(
      prisma as unknown as PrismaClient,
      ownerScope,
      NOW
    );
    expect(dto.id).toBe("cs-winner");
  });
});

describe("transição de fuso a meio do dia", () => {
  // A loja abriu/fechou o dia com o fuso automático de Lisboa e o dono
  // corrigiu para Atlantic/Azores a meio da tarde. O dia de Lisboa de
  // 29 set 2026 começa às 23:00 UTC de 28 set (UTC+1 no verão).
  const azoresScope = {
    role: "OWNER",
    shopTz: "Atlantic/Azores",
    userId: "u1",
  } as any;
  const lisbonRow = (over: Partial<SessionRow> = {}) =>
    makeRow({
      day: new Date("2026-09-28T23:00:00.000Z"),
      id: "cs-lisbon",
      timezone: "Europe/Lisbon",
      ...over,
    });

  function transitionalPrisma(row: SessionRow) {
    const prisma = makePrisma(null);
    (prisma.cashSession.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      [row]
    );
    return prisma;
  }

  it("adota a sessão aberta no fuso anterior em vez de abrir uma segunda", async () => {
    const prisma = transitionalPrisma(lisbonRow());
    const dto = await getSessionForDay(
      prisma as unknown as PrismaClient,
      azoresScope,
      NOW
    );
    expect(dto.id).toBe("cs-lisbon");
    expect(dto.timezone).toBe("Europe/Lisbon");
    expect(prisma.cashSession.create).not.toHaveBeenCalled();
  });

  it("o fecho no fuso anterior impede um segundo fecho após mudar o fuso", async () => {
    const prisma = transitionalPrisma(
      lisbonRow({ status: CashSessionStatus.CLOSED })
    );
    await expect(
      closeCashSession(
        prisma as unknown as PrismaClient,
        azoresScope,
        { countedCash: 10 },
        NOW
      )
    ).rejects.toMatchObject({ code: "CASH_SESSION_ALREADY_CLOSED" });
  });

  it("fecha a sessão adotada pelo id, não pela chave do fuso novo", async () => {
    const prisma = transitionalPrisma(lisbonRow());
    const spy = vi
      .spyOn(await import("../cash-report.service.js"), "computeCashReport")
      .mockResolvedValue({
        byMethod: [],
        byUser: [],
        date: NOW.toISOString(),
        largestPayment: null,
        summary: {
          cashTotal: 10,
          paymentCount: 1,
          totalCollected: 10,
          transferTotal: 0,
          userCount: 1,
        },
      } as never);
    await closeCashSession(
      prisma as unknown as PrismaClient,
      azoresScope,
      { countedCash: 10 },
      NOW
    );
    expect(prisma.cashSession.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "cs-lisbon" } })
    );
    // os totais do fecho cobrem o dia no fuso em que a sessão foi aberta,
    // não no fuso novo — pagamentos entre as duas meias-noites contam certos
    // cobrindo o dia da sessão no fuso em que foi aberta: 29 set em Lisboa
    // = [28 set 23:00 UTC, 29 set 23:00 UTC) — mesmo fechando com o relógio
    // noutro instante/dia.
    expect(spy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "Europe/Lisbon",
      expect.anything(),
      {
        start: new Date("2026-09-28T23:00:00.000Z"),
        end: new Date("2026-09-29T23:00:00.000Z"),
      }
    );
    spy.mockRestore();
  });

  it("sessão nova após mudança de fuso não reconta o que o fecho anterior já cobriu", async () => {
    // Cenário do overlap: a sessão UTC de 29 set fechou às 23:30 UTC
    // (cobre [29 set 00:00, 30 set 00:00) UTC). A loja mudou para Lisboa —
    // lá já é 30 set — e a sessão nova cobre [29 set 23:00, 30 set 23:00).
    // Sem o corte, os pagamentos das 23:00–24:00 UTC contavam nos dois
    // fechos. O início do relatório é truncado no fim da sessão fechada.
    const lisbonScope = {
      role: "OWNER",
      shopTz: "Europe/Lisbon",
      userId: "u1",
    } as any;
    const lisbonSession = makeRow({
      day: new Date("2026-09-29T23:00:00.000Z"),
      id: "cs-lisbon30",
      timezone: "Europe/Lisbon",
    });
    const utcClosed = makeRow({
      closedAt: new Date("2026-09-29T23:30:00.000Z"),
      day: new Date("2026-09-29T00:00:00.000Z"),
      id: "cs-utc29",
      status: CashSessionStatus.CLOSED,
      timezone: "UTC",
    });
    const prisma = makePrisma(lisbonSession);
    (prisma.cashSession.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      [utcClosed]
    );
    const spy = vi
      .spyOn(await import("../cash-report.service.js"), "computeCashReport")
      .mockResolvedValue({
        byMethod: [],
        byUser: [],
        date: NOW.toISOString(),
        largestPayment: null,
        summary: {
          cashTotal: 10,
          paymentCount: 1,
          totalCollected: 10,
          transferTotal: 0,
          userCount: 1,
        },
      } as never);
    await closeCashSession(
      prisma as unknown as PrismaClient,
      lisbonScope,
      { countedCash: 10 },
      new Date("2026-09-29T23:45:00.000Z")
    );
    expect(spy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "Europe/Lisbon",
      expect.anything(),
      {
        start: new Date("2026-09-30T00:00:00.000Z"),
        end: new Date("2026-09-30T23:00:00.000Z"),
      }
    );
    spy.mockRestore();
  });

  it("segundo fecho no fuso novo não recua até ao fecho no fuso antigo", async () => {
    // Regressão da review: a loja mudou de UTC para Lisboa. A sessão de
    // 30 set em Lisboa já fechou contiguamente (cobre até 1 out 00:00
    // Lisboa = 30 set 23:00 UTC). No dia seguinte, o fecho antigo em UTC
    // ainda está dentro da janela de 26h — mas a referência é o fecho
    // mais recente, que é contíguo e no mesmo fuso: não há recuo nenhum
    // e os pagamentos da véspera não contam em duplicado.
    const lisbonScope = {
      role: "OWNER",
      shopTz: "Europe/Lisbon",
      userId: "u1",
    } as any;
    const day2 = makeRow({
      day: new Date("2026-09-30T23:00:00.000Z"),
      id: "cs-lisbon-oct1",
      timezone: "Europe/Lisbon",
    });
    const day1Closed = makeRow({
      closedAt: new Date("2026-09-30T23:30:00.000Z"),
      day: new Date("2026-09-29T23:00:00.000Z"),
      id: "cs-lisbon30",
      status: CashSessionStatus.CLOSED,
      timezone: "Europe/Lisbon",
    });
    const oldUtcClosed = makeRow({
      closedAt: new Date("2026-09-29T23:30:00.000Z"),
      day: new Date("2026-09-29T00:00:00.000Z"),
      id: "cs-utc29",
      status: CashSessionStatus.CLOSED,
      timezone: "UTC",
    });
    const prisma = makePrisma(day2);
    (prisma.cashSession.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      [day1Closed, oldUtcClosed]
    );
    const spy = vi
      .spyOn(await import("../cash-report.service.js"), "computeCashReport")
      .mockResolvedValue({
        byMethod: [],
        byUser: [],
        date: NOW.toISOString(),
        largestPayment: null,
        summary: {
          cashTotal: 10,
          paymentCount: 1,
          totalCollected: 10,
          transferTotal: 0,
          userCount: 1,
        },
      } as never);
    await closeCashSession(
      prisma as unknown as PrismaClient,
      lisbonScope,
      { countedCash: 10 },
      new Date("2026-10-01T00:30:00.000Z")
    );
    // início exatamente na meia-noite civil de Lisboa — sem recuar para
    // o fecho UTC nem contar a véspera outra vez
    expect(spy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "Europe/Lisbon",
      expect.anything(),
      {
        start: new Date("2026-09-30T23:00:00.000Z"),
        end: new Date("2026-10-01T23:00:00.000Z"),
      }
    );
    spy.mockRestore();
  });

  it("não adota uma sessão de outro dia civil", async () => {
    // Sessão de 28 set em Lisboa — ontem. Hoje (29) não tem sessão e abre-se.
    const yesterday = lisbonRow({
      day: new Date("2026-09-27T23:00:00.000Z"),
      id: "cs-yesterday",
    });
    const prisma = transitionalPrisma(yesterday);
    const dto = await getSessionForDay(
      prisma as unknown as PrismaClient,
      azoresScope,
      NOW
    );
    expect(dto.id).not.toBe("cs-yesterday");
    expect(prisma.cashSession.create).toHaveBeenCalled();
  });
});

describe("closeCashSession", () => {
  it("freezes the report, records counted cash and divergence", async () => {
    const prisma = makePrisma(makeRow());
    const spy = vi
      .spyOn(await import("../cash-report.service.js"), "computeCashReport")
      .mockResolvedValue({
        byMethod: [],
        byUser: [],
        date: NOW.toISOString(),
        largestPayment: null,
        summary: {
          cashTotal: 112.5,
          paymentCount: 5,
          totalCollected: 300,
          transferTotal: 187.5,
          userCount: 2,
        },
      } as never);

    const dto = await closeCashSession(
      prisma as unknown as PrismaClient,
      ownerScope,
      {
        countedCash: 100.5,
        countedNonCash: 187.5,
        signatureDataUrl: "data:image/png;base64,AAA",
      },
      NOW
    );

    expect(dto.status).toBe("CLOSED");
    expect(dto.counted.cash).toBe(100.5);
    expect(dto.divergence.cash).toBe(-12);
    expect(prisma.cashSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          cashDivergence: -12,
          countedCash: 100.5,
          countedNonCash: 187.5,
          closedById: "u1",
          signatureDataUrl: "data:image/png;base64,AAA",
          status: CashSessionStatus.CLOSED,
        }),
      })
    );
    spy.mockRestore();
  });

  it("rejects closing an already closed day", async () => {
    const prisma = makePrisma(makeRow({ status: CashSessionStatus.CLOSED }));
    await expect(
      closeCashSession(
        prisma as unknown as PrismaClient,
        ownerScope,
        { countedCash: 10 },
        NOW
      )
    ).rejects.toMatchObject({ code: "CASH_SESSION_ALREADY_CLOSED" });
  });
});

describe("reopenCashSession", () => {
  it("clears the count and signature, increments reopenCount", async () => {
    const prisma = makePrisma(
      makeRow({
        closedAt: new Date("2026-09-29T18:00:00.000Z"),
        closedBy: { id: "u1", name: "Owner", username: "owner" },
        countedCash: 100,
        cashDivergence: -12.5,
        signatureDataUrl: "data:image/png;base64,AAA",
        status: CashSessionStatus.CLOSED,
      })
    );

    const dto = await reopenCashSession(
      prisma as unknown as PrismaClient,
      ownerScope,
      NOW
    );

    expect(dto.status).toBe("OPEN");
    expect(dto.reopenCount).toBe(1);
    expect(prisma.cashSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          cashDivergence: null,
          countedCash: null,
          countedNonCash: null,
          countedTotalCollected: null,
          closedAt: null,
          closedById: null,
          note: null,
          reopenCount: { increment: 1 },
          signatureDataUrl: null,
          status: CashSessionStatus.OPEN,
        }),
      })
    );
  });

  it("rejects reopening a day that is still open", async () => {
    const prisma = makePrisma(makeRow());
    await expect(
      reopenCashSession(prisma as unknown as PrismaClient, ownerScope, NOW)
    ).rejects.toMatchObject({ code: "CASH_SESSION_NOT_CLOSED" });
  });
});
