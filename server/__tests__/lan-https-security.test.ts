import { describe, expect, it } from "vitest";
import { lanHttpsTrustedOrigin } from "../lib/auth.js";
import { secureCookieForHttps } from "../plugins/security.js";
import { originAllowed } from "../plugins/websocket.js";

describe("segurança específica do HTTPS LAN", () => {
  it("reenforça cookies de uma resposta TLS sem depender do APP_URL", () => {
    const rewritten = secureCookieForHttps(
      "session=abc; Path=/; HttpOnly; SameSite=Lax"
    );
    expect(rewritten).toContain("Secure");
    expect(rewritten).toContain("SameSite=None");
    expect(rewritten).not.toContain("SameSite=Lax");

    const alreadySecure = secureCookieForHttps(
      "session=abc; Path=/; Secure; SameSite=None"
    );
    expect(alreadySecure.match(/Secure/g)).toHaveLength(1);
    expect(alreadySecure.match(/SameSite=/g)).toHaveLength(1);
  });

  it("separa a confiança do nome Cloud da do nome manual", () => {
    const cloudHost = "abc123.lan.oficinaos.app";
    const manualHost = "loja1.example.test";
    expect(
      lanHttpsTrustedOrigin({ lanHttpsHostname: cloudHost }, 4443)
    ).toBeNull();

    // Fallback manual: só quando o hostname público voltou a ser o manual.
    expect(
      lanHttpsTrustedOrigin(
        {
          lanHttpsHostname: manualHost,
          lanHttpsManualHostname: manualHost,
          lanHttpsManualUpdatedAt: new Date(),
        },
        4443
      )
    ).toBe(`https://${manualHost}:4443`);
    expect(
      lanHttpsTrustedOrigin(
        {
          lanHttpsHostname: manualHost,
          lanHttpsManualHostname: manualHost,
          lanHttpsManualUpdatedAt: new Date(),
        },
        443
      )
    ).toBe(`https://${manualHost}`);

    // Pro fresco confia no nome Cloud exato; sem porta pública não confia.
    expect(
      lanHttpsTrustedOrigin(
        {
          cloudEntitlements: ["lan-https"],
          cloudSyncedAt: new Date(),
          lanHttpsHostname: cloudHost,
        },
        4443
      )
    ).toBe(`https://${cloudHost}:4443`);
    expect(
      lanHttpsTrustedOrigin(
        {
          cloudEntitlements: ["lan-https"],
          cloudSyncedAt: new Date(),
          lanHttpsHostname: cloudHost,
        },
        null
      )
    ).toBeNull();

    // Depois da revogação, um manual guardado não reautoriza o nome Cloud.
    expect(
      lanHttpsTrustedOrigin(
        {
          lanHttpsHostname: cloudHost,
          lanHttpsManualHostname: manualHost,
          lanHttpsManualUpdatedAt: new Date(),
        },
        4443
      )
    ).toBeNull();

    // Na primeira ativação Pro o fallback manual ativo continua utilizável
    // até a primeira emissão Cloud trocar os metadados públicos.
    expect(
      lanHttpsTrustedOrigin(
        {
          cloudEntitlements: ["lan-https"],
          cloudSyncedAt: new Date(),
          lanHttpsHostname: manualHost,
          lanHttpsManualHostname: manualHost,
          lanHttpsManualUpdatedAt: new Date(),
        },
        4443
      )
    ).toBe(`https://${manualHost}:4443`);
  });

  it("aceita websocket same-origin no hostname HTTPS e recusa outro host", () => {
    expect(
      originAllowed(
        "https://abc123.lan.oficinaos.app:4443",
        "abc123.lan.oficinaos.app:4443"
      )
    ).toBe(true);
    expect(
      originAllowed(
        "https://evil.lan.oficinaos.app:4443",
        "abc123.lan.oficinaos.app:4443"
      )
    ).toBe(false);
  });
});
