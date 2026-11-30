import { AppError } from "@shared/errors/app-error.js";
import { describe, expect, it, vi } from "vitest";
import { assertTimezoneChangeAllowed } from "../routes/settings.js";

function fakePrisma(openSession: { id: string } | null) {
  return {
    cashSession: {
      findFirst: vi.fn().mockResolvedValue(openSession),
    },
  } as never;
}

describe("assertTimezoneChangeAllowed", () => {
  it("mudar o fuso com a caixa aberta é recusado com CASH_SESSION_OPEN", async () => {
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma({ id: "cs-1" }),
        { countryCode: "PT", timezone: null },
        { timezone: "Atlantic/Azores" }
      )
    ).rejects.toMatchObject({ code: "CASH_SESSION_OPEN" });
  });

  it("com a caixa fechada a mudança é aceite", async () => {
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma(null),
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
        fakePrisma({ id: "cs-1" }),
        { countryCode: "PT", timezone: "Europe/Lisbon" },
        { timezone: "Europe/Lisbon" }
      )
    ).resolves.toBeUndefined();
  });

  it("mudança de país que altera o fuso efetivo também é bloqueada", async () => {
    await expect(
      assertTimezoneChangeAllowed(
        fakePrisma({ id: "cs-1" }),
        { countryCode: "PT", timezone: null },
        { countryCode: "ES" }
      )
    ).rejects.toBeInstanceOf(AppError);
  });
});
