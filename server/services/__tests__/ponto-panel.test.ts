import { describe, expect, it, vi } from "vitest";

// Fila de validação do livro de ponto: uma linha já corrigida (a
// correção é outra entrada — aprovada ou ela própria pendente) não
// pode continuar na fila — validá-la já não muda o apuramento e
// escondia a correção que realmente precisa de decisão.

import type { DbClient } from "../../repositories/types.js";
import {
  getHours,
  getMissingExits,
  listPending,
  listRecentDecisions,
} from "../ponto-panel.service.js";

describe("listPending", () => {
  it("exclui linhas já corrigidas da fila de validação", async () => {
    const findMany = vi.fn(() => Promise.resolve([]));
    const prisma = {
      timeEntry: { findMany },
    } as unknown as DbClient;

    const rows = await listPending(prisma);

    expect(rows).toEqual([]);
    const call = findMany.mock.calls[0] as unknown[] | undefined;
    const where = (call?.[0] as { where: object }).where;
    expect(where).toMatchObject({
      corrections: { none: {} },
      status: "POR_VALIDAR",
      validations: { none: {} },
    });
  });
});

describe("listRecentDecisions", () => {
  it("traz decisões dos últimos 7 dias sem substituídas — a reversão precisa da lista", async () => {
    const findMany = vi.fn(() => Promise.resolve([]));
    const prisma = {
      timeEntry: { findMany },
    } as unknown as DbClient;

    const rows = await listRecentDecisions(prisma);

    expect(rows).toEqual([]);
    const call = findMany.mock.calls[0] as unknown[] | undefined;
    const where = (call?.[0] as { where: object }).where;
    expect(where).toMatchObject({
      corrections: { none: {} },
      validations: { some: { at: { gte: expect.any(Date) } } },
    });
  });

  it("ordena pelo instante da decisão mais recente, não da picagem", async () => {
    // Picagem ANTIGA decidida agora tem de aparecer primeiro — por
    // `at` ficava enterrada atrás de picagens recentes e o gestor não
    // conseguia reverter a decisão que acabou de tomar.
    const mk = (
      id: string,
      punchIso: string,
      decisionIso: string,
      decision: string
    ) => ({
      at: new Date(punchIso),
      corrections: [],
      corrects: null,
      createdAt: new Date(punchIso),
      createdBy: null,
      id,
      proofs: {},
      reason: null,
      status: "POR_VALIDAR",
      transport: "MANUAL",
      type: "SAIDA",
      user: { id: "u-1", name: "Ana", phoneE164: null, username: "ana" },
      validations: [
        {
          at: new Date(decisionIso),
          byUser: { name: "Gestor", username: "gestor" },
          decision,
          id: `v-${id}`,
          note: null,
        },
      ],
    });
    // O Prisma devolve por `at` desc — a picagem recente vem primeiro.
    const rows = [
      mk(
        "recente",
        "2026-01-09T18:00:00.000Z",
        "2026-01-09T18:30:00.000Z",
        "APROVADO"
      ),
      mk(
        "antiga",
        "2026-01-05T18:00:00.000Z",
        "2026-01-10T11:00:00.000Z",
        "RECUSADO"
      ),
    ];
    const findMany = vi.fn(() => Promise.resolve(rows));
    const prisma = {
      timeEntry: { findMany },
    } as unknown as DbClient;

    const out = await listRecentDecisions(
      prisma,
      new Date("2026-01-10T12:00:00.000Z")
    );

    // A decidida AGORA (picagem antiga) lidera a lista.
    expect(out.map((e) => e.id)).toEqual(["antiga", "recente"]);
    expect(out[0]?.effectiveStatus).toBe("RECUSADO");
  });

  it("ordena ANTES do corte de 50 — decisão nova em picagem antiga sobrevive", async () => {
    // 51 picagens ordenadas por `at` desc (como o Prisma devolve): a
    // 51.ª — a picagem mais antiga — tem a decisão mais RECENTE. Se o
    // serviço cortasse antes de ordenar, essa linha nunca entrava no
    // painel e a decisão acabada de tomar era irreversível.
    const mk = (id: string, punchIso: string, decisionIso: string) => ({
      at: new Date(punchIso),
      corrections: [],
      corrects: null,
      createdAt: new Date(punchIso),
      createdBy: null,
      id,
      proofs: {},
      reason: null,
      status: "POR_VALIDAR",
      transport: "MANUAL",
      type: "SAIDA",
      user: { id: "u-1", name: "Ana", phoneE164: null, username: "ana" },
      validations: [
        {
          at: new Date(decisionIso),
          byUser: { name: "Gestor", username: "gestor" },
          decision: "APROVADO",
          id: `v-${id}`,
          note: null,
        },
      ],
    });
    const rows: ReturnType<typeof mk>[] = [];
    for (let i = 0; i < 51; i += 1) {
      // picagens desc: índice maior = picagem mais antiga
      const punch = new Date(
        Date.UTC(2026, 0, 27, 8, 0) - i * 60_000
      ).toISOString();
      // decisões asc pelo índice: a picagem mais antiga (i=50) decide-se por último
      const decision = new Date(
        Date.UTC(2026, 0, 28, 8, 0) + i * 60_000
      ).toISOString();
      rows.push(mk(`e-${i}`, punch, decision));
    }
    const findMany = vi.fn(() => Promise.resolve(rows));
    const prisma = {
      timeEntry: { findMany },
    } as unknown as DbClient;

    const out = await listRecentDecisions(
      prisma,
      new Date("2026-01-28T12:00:00.000Z")
    );

    expect(out).toHaveLength(50);
    // a decisão mais recente — da picagem mais antiga — lidera e NÃO cai no corte
    expect(out[0]?.id).toBe("e-50");
    // a decisão mais antiga é a única que fica de fora
    expect(out.some((e) => e.id === "e-0")).toBe(false);
  });
});

describe("emparelhamento sem overnight (decisão 2026-11-25)", () => {
  // Cenário do review: ENTRADA seg 09:00 sem saída; ENTRADA ter 09:00
  // REJEITADA; SAIDA ter 18:00 válida. Antes a SAIDA de terça fechava o
  // turno de segunda e contava a noite inteira (~33 h).
  const TZ = "Europe/Lisbon";

  function row(id: string, iso: string, type: string, decision: string | null) {
    return {
      at: new Date(iso),
      corrections: [],
      corrects: null,
      createdAt: new Date(iso),
      id,
      proofs: {},
      status: decision ? "POR_VALIDAR" : "APROVADO",
      type,
      userId: "u1",
      validations: decision
        ? [{ at: new Date(iso), decision, id: `v-${id}` }]
        : [],
    };
  }

  function prismaCom(
    rows: unknown[],
    schedule?: { end: string; start: string }
  ) {
    return {
      timeEntry: {
        findMany: vi.fn((args?: { distinct?: unknown }) =>
          Promise.resolve(args?.distinct ? [{ userId: "u1" }] : rows)
        ),
      },
      user: {
        findMany: vi.fn(() =>
          Promise.resolve([
            {
              id: "u1",
              name: "Zé",
              pontoScheduleEnd: schedule?.end ?? null,
              pontoScheduleStart: schedule?.start ?? null,
              username: "ze",
            },
          ])
        ),
      },
    } as unknown as DbClient;
  }

  const rows = [
    row("e1", "2026-01-05T09:00:00.000Z", "ENTRADA", null), // seg
    row("e2", "2026-01-06T09:00:00.000Z", "ENTRADA", "RECUSADO"), // ter — rejeitada
    row("e3", "2026-01-06T18:00:00.000Z", "SAIDA", null), // ter
  ];
  const range = {
    end: new Date("2026-01-12T00:00:00.000Z"),
    fromDate: "2026-01-05",
    start: new Date("2026-01-05T00:00:00.000Z"),
    toDate: "2026-01-11",
  };

  it("a SAIDA de terça NUNCA fecha o turno de segunda — sem as ~33 h", async () => {
    const out = await getHours(prismaCom(rows), TZ, range, undefined);
    const seg = out.days.find(
      (d) => d.date === "2026-01-05" && d.userId === "u1"
    );
    // Segunda corta no fim do próprio dia (09:00→24:00 = 900 min),
    // nunca atravessa a meia-noite.
    expect(seg?.hours.workedMinutes).toBe(900);
    // E fica esquecimento para o gestor fechar à mão.
    expect(seg?.hours.missingExit).toBe(true);
    // Terça não tem intervalo utilizável (ENTRADA rejeitada) — a SAIDA
    // órfã não conta horas nem para trás nem para a frente.
    const ter = out.days.find(
      (d) => d.date === "2026-01-06" && d.userId === "u1"
    );
    expect(ter?.hours.workedMinutes ?? 0).toBe(0);
  });

  it("fecho no MESMO dia civil continua a emparelhar (caso preservado)", async () => {
    const normais = [
      row("n1", "2026-01-05T09:00:00.000Z", "ENTRADA", null),
      row("n2", "2026-01-05T18:00:00.000Z", "SAIDA", null),
    ];
    const out = await getHours(prismaCom(normais), TZ, range, undefined);
    const seg = out.days.find(
      (d) => d.date === "2026-01-05" && d.userId === "u1"
    );
    expect(seg?.hours.workedMinutes).toBe(540);
    expect(seg?.hours.missingExit).toBe(false);
  });

  it("missing-exits lista a segunda — o fecho de terça não a resolve", async () => {
    const out = await getMissingExits(prismaCom(rows), TZ, range);
    expect(out.some((m) => m.date === "2026-01-05" && m.userId === "u1")).toBe(
      true
    );
  });

  it("correção da presumida depois da meia-noite fecha a véspera sem contar além da meia-noite", async () => {
    // Entrada 20:00, presumida 23:55 e SAIDA real 00:10 que a substitui.
    // As horas continuam cortadas à meia-noite (4h), mas a saída pertence
    // ao turno da véspera: o dia não pode voltar a pedir correção manual.
    const shiftOpen = "2026-01-05T20:00:00.000Z";
    const presumedProofs = {
      exitReminderPresumed: true,
      exitReminderShiftOpenAt: shiftOpen,
    };
    const entrada = row("n1", shiftOpen, "ENTRADA", null);
    const presumida = row("n2", "2026-01-05T23:55:00.000Z", "SAIDA", null);
    presumida.proofs = presumedProofs;
    (presumida as { corrections: unknown[] }).corrections = [{ id: "n3" }];
    const correcao = row("n3", "2026-01-06T00:10:00.000Z", "SAIDA", null);
    (correcao as unknown as { correctsId: string }).correctsId = "n2";
    (correcao as { corrects: unknown }).corrects = {
      at: new Date("2026-01-05T23:55:00.000Z"),
      proofs: presumedProofs,
    };
    const umDia = {
      end: new Date("2026-01-06T00:00:00.000Z"),
      fromDate: "2026-01-05",
      start: new Date("2026-01-05T00:00:00.000Z"),
      toDate: "2026-01-05",
    };

    const prisma = prismaCom([entrada, presumida, correcao], {
      end: "23:55",
      start: "20:00",
    });
    const hours = await getHours(prisma, TZ, umDia, undefined);
    const dia = hours.days.find((d) => d.date === "2026-01-05");
    expect(dia?.hours.workedMinutes).toBe(240);
    expect(dia?.hours.missingExit).toBe(false);
    // A saída real foi DEPOIS do fim previsto (23:55 → 00:10). Cortar as
    // horas à meia-noite não a transforma numa saída antecipada de 1425 min.
    expect(dia?.hours.earlyExitMinutes).toBe(0);

    const missing = await getMissingExits(
      prismaCom([entrada, presumida, correcao]),
      TZ,
      umDia
    );
    expect(missing.some((m) => m.date === "2026-01-05")).toBe(false);

    // Além do comportamento com as linhas devolvidas, a query tem de ir
    // buscar correções fora do corte através do alvo e incluir esse alvo
    // para derivar o dia do turno. O mock não pode depender de já trazer
    // tudo “por acaso”.
    const findMany = (
      prisma as unknown as {
        timeEntry: {
          findMany: {
            mock: { calls: [Record<string, unknown> | undefined][] };
          };
        };
      }
    ).timeEntry.findMany;
    const computeArgs = findMany.mock.calls
      .map(([arg]) => arg)
      .find((arg) => arg && !("distinct" in arg));
    expect(computeArgs).toMatchObject({
      include: { corrects: { select: { at: true, proofs: true } } },
      where: {
        OR: [
          { at: { gte: umDia.start, lt: umDia.end } },
          { corrects: { is: { at: { gte: umDia.start, lt: umDia.end } } } },
        ],
      },
    });
  });
});

describe("photoSentAts — prova fotográfica na exportação de horas", () => {
  const TZ = "Europe/Lisbon";

  function row(
    id: string,
    iso: string,
    type: string,
    decision: string | null,
    photoSentAt?: string
  ) {
    return {
      at: new Date(iso),
      corrections: [],
      corrects: null,
      correctsId: null,
      createdAt: new Date(iso),
      id,
      proofs: photoSentAt ? { photoSentAt } : {},
      status: decision ? "POR_VALIDAR" : "APROVADO",
      type,
      userId: "u1",
      validations: decision
        ? [{ at: new Date(iso), decision, id: `v-${id}` }]
        : [],
    };
  }

  function prismaCom(rows: unknown[]) {
    return {
      timeEntry: {
        findMany: vi.fn((args?: { distinct?: unknown }) =>
          Promise.resolve(args?.distinct ? [{ userId: "u1" }] : rows)
        ),
      },
      user: {
        findMany: vi.fn(() =>
          Promise.resolve([{ id: "u1", name: "Zé", username: "ze" }])
        ),
      },
    } as unknown as DbClient;
  }

  const range = {
    end: new Date("2026-01-06T00:00:00.000Z"),
    fromDate: "2026-01-05",
    start: new Date("2026-01-05T00:00:00.000Z"),
    toDate: "2026-01-05",
  };

  it("inclui a hora da foto em picagens recusadas e substituídas, não só nas que contam horas", async () => {
    // A prova continua a existir (e é legalmente relevante) mesmo quando a
    // picagem é recusada ou substituída — a exportação tem de a mostrar.
    const rows = [
      row(
        "e1",
        "2026-01-05T09:00:00.000Z",
        "ENTRADA",
        null,
        "2026-01-05T09:01:00.000Z"
      ),
      row(
        "e2",
        "2026-01-05T18:00:00.000Z",
        "SAIDA",
        "RECUSADO",
        "2026-01-05T18:01:00.000Z"
      ),
    ];
    const out = await getHours(prismaCom(rows), TZ, range, undefined);
    const day = out.days.find((d) => d.date === "2026-01-05");
    expect(day?.hours.photoSentAts).toEqual([
      "2026-01-05T09:01:00.000Z",
      "2026-01-05T18:01:00.000Z",
    ]);
  });

  it("mantém a hora da foto de uma picagem substituída sem a contar nas horas", async () => {
    // A original é substituída por uma correção: sai dos cálculos de
    // horas, mas a prova fotográfica continua na exportação.
    const superseded = row(
      "e2",
      "2026-01-05T18:00:00.000Z",
      "SAIDA",
      null,
      "2026-01-05T18:01:00.000Z"
    );
    (superseded as { corrections: unknown[] }).corrections = [
      {
        at: new Date("2026-01-05T18:30:00.000Z"),
        correctsId: "e2",
        id: "c1",
        proofs: {},
        status: "APROVADO",
        type: "SAIDA",
        userId: "u1",
        validations: [],
      },
    ];
    const rows = [
      row(
        "e1",
        "2026-01-05T09:00:00.000Z",
        "ENTRADA",
        null,
        "2026-01-05T09:01:00.000Z"
      ),
      row("e3", "2026-01-05T12:00:00.000Z", "SAIDA", null),
      superseded,
    ];
    const out = await getHours(prismaCom(rows), TZ, range, undefined);
    const day = out.days.find((d) => d.date === "2026-01-05");
    // a foto da substituída continua visível…
    expect(day?.hours.photoSentAts).toContain("2026-01-05T18:01:00.000Z");
    // …mas não volta a contar nas horas: só conta o par eficaz
    // 09:00–12:00, sem o tramo até às 18:00 da substituída.
    expect(day?.hours.workedMinutes).toBe(180);
  });

  it("entries sem foto não produzem entradas vazias", async () => {
    const rows = [
      row("e1", "2026-01-05T09:00:00.000Z", "ENTRADA", null),
      row("e2", "2026-01-05T18:00:00.000Z", "SAIDA", null),
    ];
    const out = await getHours(prismaCom(rows), TZ, range, undefined);
    const day = out.days.find((d) => d.date === "2026-01-05");
    expect(day?.hours.photoSentAts).toEqual([]);
  });
});
