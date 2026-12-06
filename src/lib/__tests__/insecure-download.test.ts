import { describe, expect, it } from "vitest";
import { isInsecureLanDownload } from "../insecure-download";

describe("isInsecureLanDownload", () => {
  it("deteta HTTP num IP privado da LAN", () => {
    expect(
      isInsecureLanDownload({ hostname: "192.168.1.20", protocol: "http:" })
    ).toBe(true);
  });

  it("não deteta loopback nem HTTPS", () => {
    expect(
      isInsecureLanDownload({ hostname: "localhost", protocol: "http:" })
    ).toBe(false);
    expect(
      isInsecureLanDownload({ hostname: "192.168.1.20", protocol: "https:" })
    ).toBe(false);
  });
});
