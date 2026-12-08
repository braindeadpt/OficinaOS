import { describe, expect, it } from "vitest";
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
