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

  it("só confia na origem LAN com Pro ativo ou fallback manual", () => {
    const hostname = "abc123.lan.oficinaos.app";
    expect(
      lanHttpsTrustedOrigin({ lanHttpsHostname: hostname }, 4443)
    ).toBeNull();
    expect(
      lanHttpsTrustedOrigin(
        {
          lanHttpsHostname: hostname,
          lanHttpsManualUpdatedAt: new Date(),
        },
        4443
      )
    ).toBe(`https://${hostname}:4443`);
    expect(
      lanHttpsTrustedOrigin(
        {
          lanHttpsHostname: hostname,
          lanHttpsManualUpdatedAt: new Date(),
        },
        443
      )
    ).toBe(`https://${hostname}`);
    expect(
      lanHttpsTrustedOrigin(
        {
          cloudEntitlements: ["lan-https"],
          cloudSyncedAt: new Date(),
          lanHttpsHostname: hostname,
        },
        4443
      )
    ).toBe(`https://${hostname}:4443`);
    expect(
      lanHttpsTrustedOrigin(
        {
          cloudEntitlements: ["lan-https"],
          cloudSyncedAt: new Date(),
          lanHttpsHostname: hostname,
        },
        null
      )
    ).toBeNull();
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
