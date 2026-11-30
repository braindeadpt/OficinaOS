import { AppError } from "@shared/errors/app-error.js";
import { describe, expect, it, vi } from "vitest";
import { assertTimezoneChangeAllowed } from "../routes/settings.js";

/** Sessão aberta HOJE no fuso dado: o dia civil atual nesse fuso. */
function openToday(timezone: string) {
  // meia-noite de hoje em UTC serve para o teste correr em qualquer fuso do
  // processo — a janela de 3 dias cobre a diferença civil
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  return { day, timezone };
}

function fakePrisma(rows: { day: Date; timezone: string }[]) {
  return {
    cashSession: {
      findMany: vi.fn().mockResolvedValue(rows),
    },
  } as never;
}

describe("assertTimezoneChangeAllowed", () => {
  it("mudar o fuso com a caixa aberta é recusado com CASH_SESSION_OPEN", async () => {
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma([openToday("Europe/Lisbon")]),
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
        fakePrisma([openToday("Europe/Lisbon")]),
        { countryCode: "PT", timezone: "Europe/Lisbon" },
        { timezone: "Europe/Lisbon" }
      )
    ).resolves.toBeUndefined();
  });

  it("sessão esquecida aberta de há dias não bloqueia para sempre", async () => {
    // o fecho só atua no dia de hoje — se uma sessão de há 5 dias ficasse
    // a bloquear, o fuso nunca mais podia mudar (beco operacional)
    const stale = new Date(Date.now() - 5 * 86_400_000);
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
        fakePrisma([openToday("Europe/Lisbon")]),
        { countryCode: "PT", timezone: null },
        { countryCode: "ES" }
      )
    ).rejects.toBeInstanceOf(AppError);
  });
});
