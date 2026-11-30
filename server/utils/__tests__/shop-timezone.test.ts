import { describe, expect, it } from "vitest";
import { resolveShopTimezone } from "../../../shared/timezones";
import { formatTemplateVars } from "../../services/notification-renderer.js";
import { dayRange } from "../time-range.js";

describe("resolveShopTimezone", () => {
  it("loja ES sem fuso definido deriva Europe/Madrid do país", () => {
    expect(resolveShopTimezone({ countryCode: "ES", timezone: null })).toBe(
      "Europe/Madrid"
    );
    expect(resolveShopTimezone({ countryCode: "es", timezone: "" })).toBe(
      "Europe/Madrid"
    );
  });

  it("loja PT nos Açores com o fuso definido usa-o (o país não o sobrepõe)", () => {
    expect(
      resolveShopTimezone({ countryCode: "PT", timezone: "Atlantic/Azores" })
    ).toBe("Atlantic/Azores");
  });

  it("sem fuso nem país conhecido cai no TZ do processo e depois em UTC", () => {
    const original = process.env.TZ;
    process.env.TZ = "America/New_York";
    expect(resolveShopTimezone({ countryCode: "XX", timezone: null })).toBe(
      "America/New_York"
    );
    process.env.TZ = "";
    expect(resolveShopTimezone({ countryCode: "XX", timezone: null })).toBe(
      "UTC"
    );
    expect(resolveShopTimezone(null)).toBe("UTC");
    expect(resolveShopTimezone(undefined)).toBe("UTC");
    if (original === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = original;
    }
  });

  it("definição inválida («Lisboa») numa loja PT cai no fuso do país", () => {
    // o valor inválido é ignorado com aviso no log e a resolução segue a
    // cadeia — nenhum consumidor recebe um fuso que o Intl rejeitaria
    expect(resolveShopTimezone({ countryCode: "PT", timezone: "Lisboa" })).toBe(
      "Europe/Lisbon"
    );
  });

  it("envio por modelo da Meta com definição inválida não rebenta", () => {
    // a cadeia real: resolveShopTimezone alimenta o formatTemplateVars dos
    // parâmetros do modelo — com «Lisboa» gravado, o fuso resolvido é
    // válido e a formatação da data com hora acontece em Lisboa
    const tz = resolveShopTimezone({ countryCode: "PT", timezone: "Lisboa" });
    const vars = formatTemplateVars(
      { entrega: "2026-07-15T23:30:00.000Z" },
      "pt",
      tz
    );
    expect(vars.entrega).toContain("16");
  });

  it("TZ do processo inválido também é ignorado e cai em UTC", () => {
    const original = process.env.TZ;
    process.env.TZ = "Lisboa";
    expect(resolveShopTimezone(null)).toBe("UTC");
    if (original === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = original;
    }
  });

  it("marcação de ponto às 23:30 de Paris fica no dia certo", () => {
    // 15 jul 2026, 23:30 em Paris (CEST, UTC+2) = 21:30 UTC do dia 15.
    // A marcação pertence ao dia 15 para a loja — nem ao dia 16 (erro de
    // somar o fuso a dobrar) nem a um dia UTC diferente da etiqueta civil.
    const tz = resolveShopTimezone({ countryCode: "FR", timezone: null });
    expect(tz).toBe("Europe/Paris");
    const marcacao = new Date("2026-07-15T21:30:00.000Z");
    expect(dayRange(tz, marcacao).date).toBe("2026-07-15");
    // E a viragem discrimina o fuso: 22:30 UTC já é 00:30 do dia 16 em Paris,
    // quando em UTC ainda seria dia 15.
    const tardia = new Date("2026-07-15T22:30:00.000Z");
    expect(dayRange(tz, tardia).date).toBe("2026-07-16");
    expect(dayRange("UTC", tardia).date).toBe("2026-07-15");
  });
});
