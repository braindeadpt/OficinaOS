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

function openToday() {
  return { day: LISBON_DAY_START, timezone: "Europe/Lisbon" };
}

function fakePrisma(rows: { day: Date; timezone: string }[]) {
  return {
    cashSession: {
      findMany: vi.fn().mockResolvedValue(rows),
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

  it("mudar o fuso com a caixa aberta é recusado com CASH_SESSION_OPEN", async () => {
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma([openToday()]),
        { countryCode: "PT", timezone: null },
        { timezone: "Atlantic/Azores" }
      )
    ).rejects.toMatchObject({ code: "CASH_SESSION_OPEN" });
  });

  it("com a caixa fechada a mudança é aceite", async () => {
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma([]),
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
        fakePrisma([openToday()]),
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
        fakePrisma([{ day: stale, timezone: "Europe/Lisbon" }]),
        { countryCode: "PT", timezone: null },
        { timezone: "Atlantic/Azores" }
      )
    ).resolves.toBeUndefined();
  });

  it("mudança de país que altera o fuso efetivo também é bloqueada", async () => {
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma([openToday()]),
        { countryCode: "PT", timezone: null },
        { countryCode: "ES" }
      )
    ).rejects.toBeInstanceOf(AppError);
  });
});
