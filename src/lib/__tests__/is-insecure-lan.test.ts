// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { isInsecureLanHttp } from "@/lib/is-insecure-lan";

describe("isInsecureLanHttp", () => {
  it("identifica HTTP num IP privado ou hostname de LAN", () => {
    expect(
      isInsecureLanHttp({ hostname: "192.168.1.50", protocol: "http:" })
    ).toBe(true);
    expect(
      isInsecureLanHttp({ hostname: "oficina.local", protocol: "http:" })
    ).toBe(true);
  });

  it("não identifica HTTPS nem loopback como LAN insegura", () => {
    expect(
      isInsecureLanHttp({ hostname: "192.168.1.50", protocol: "https:" })
    ).toBe(false);
    for (const hostname of ["localhost", "127.0.0.1", "::1", "[::1]"]) {
      expect(isInsecureLanHttp({ hostname, protocol: "http:" })).toBe(false);
    }
  });
});
