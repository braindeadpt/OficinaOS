import { AppError } from "@shared/errors/app-error.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertTimezoneChangeAllowed } from "../routes/settings.js";

// Relógio fixo em 2026-07-15T23:30Z: em Lisboa já é 16 jul 00:30 — as
// datas civis de UTC e Lisboa diferem, por isso o teste discrimina mesmo
// a virgem do dia. O início do dia da sessão fica hardcoded (23:00 UTC de
// 15 jul = meia-noite de 16 jul em Lisboa), sem usar a função da
// validação — se a lógica civil da implementação partir, o teste falha.
const NOW_FIXED = new Date("2026-07-15T23:30:00.000Z");
const LISBON_DAY_START = new Date("2026-07-15T23:00:00.000Z");
const LISBON_YESTERDAY_START = new Date("2026-07-14T23:00:00.000Z");

interface SessionRow {
  day: Date;
  status: string;
  timezone: string;
}

function sessionToday(status: string): SessionRow {
  return { day: LISBON_DAY_START, status, timezone: "Europe/Lisbon" };
}

// Mock filtrante: aplica o `where` que a implementação pedir. Se ela
// filtrar indevidamente por status (ex.: só OPEN), a sessão fechada de
// hoje some dos resultados e o teste «fechada hoje → recusado» falha —
// é isso que o torna discriminating.
function fakePrisma(rows: SessionRow[]) {
  return {
    cashSession: {
      findMany: vi
        .fn()
        .mockImplementation(
          (args: { where?: { day?: { gte?: Date }; status?: string } }) => {
            let out = rows;
            const where = args?.where;
            if (where?.status) {
              out = out.filter((r) => r.status === where.status);
            }
            if (where?.day?.gte) {
              out = out.filter((r) => r.day >= (where.day?.gte as Date));
            }
            return Promise.resolve(out);
          }
        ),
    },
  } as never;
}

describe("assertTimezoneChangeAllowed", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_FIXED);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("mudar o fuso com a caixa aberta é recusado com CASH_SESSION_TODAY", async () => {
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma([sessionToday("OPEN")]),
        { countryCode: "PT", timezone: null },
        { timezone: "Atlantic/Azores" }
      )
    ).rejects.toMatchObject({ code: "CASH_SESSION_TODAY" });
  });

  it("mudar o fuso com a caixa já fechada hoje também é recusado", async () => {
    // um segundo fecho no fuso novo voltaria a contar os pagamentos do
    // primeiro — por isso o fuso só muda em dias sem caixa nenhuma
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma([sessionToday("CLOSED")]),
        { countryCode: "PT", timezone: null },
        { timezone: "Atlantic/Azores" }
      )
    ).rejects.toMatchObject({ code: "CASH_SESSION_TODAY" });
  });

  it("última sessão ontem — a mudança é aceite", async () => {
    // o fecho de ontem cobre [ontem 23:00Z, hoje 23:00Z) e o relógio está
    // a 23:30Z de hoje: já fora desse dia civil, nada é contado duas vezes
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma([
          {
            day: LISBON_YESTERDAY_START,
            status: "CLOSED",
            timezone: "Europe/Lisbon",
          },
        ]),
        { countryCode: "PT", timezone: null },
        { timezone: "Atlantic/Azores" }
      )
    ).resolves.toBeUndefined();
  });

  it("caixa aberta mas fuso efetivo inalterado — a gravação passa", async () => {
    // mudar o país de PT para PT ou regravar o mesmo fuso não muda o
    // fuso efetivo: não há transição nenhuma, a caixa pode continuar aberta
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma([sessionToday("OPEN")]),
        { countryCode: "PT", timezone: "Europe/Lisbon" },
        { timezone: "Europe/Lisbon" }
      )
    ).resolves.toBeUndefined();
  });

  it("sessão esquecida aberta de há dias não bloqueia para sempre", async () => {
    // o fecho só atua no dia de hoje — se uma sessão de há 5 dias ficasse
    // a bloquear, o fuso nunca mais podia mudar (beco operacional)
    const stale = new Date(NOW_FIXED.getTime() - 5 * 86_400_000);
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma([{ day: stale, status: "OPEN", timezone: "Europe/Lisbon" }]),
        { countryCode: "PT", timezone: null },
        { timezone: "Atlantic/Azores" }
      )
    ).resolves.toBeUndefined();
  });

  it("mudança de país que altera o fuso efetivo também é bloqueada", async () => {
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma([sessionToday("OPEN")]),
        { countryCode: "PT", timezone: null },
        { countryCode: "ES" }
      )
    ).rejects.toBeInstanceOf(AppError);
  });
});
