import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const PUBLISHED_ZERO_RE = /published:\s*["']?0["']?/;

function repoFile(name: string): string {
  return fs.readFileSync(path.join(process.cwd(), name), "utf8");
}

describe("publicação Docker do HTTPS LAN", () => {
  it("compose base é HTTP-only e o overlay publica só uma porta fixa", () => {
    for (const name of ["docker-compose.yml", "docker-compose.app.yml"]) {
      const compose = repoFile(name);
      expect(compose).toContain('LAN_HTTPS_PUBLIC_PORT: "0"');
      expect(compose).not.toContain("${LAN_HTTPS_PUBLIC_PORT");
      expect(compose).not.toMatch(PUBLISHED_ZERO_RE);
      expect(compose).not.toContain('"0:4443"');
    }

    const overlay = repoFile("docker-compose.lan-https.yml");
    expect(overlay).toContain('"4443:4443"');
    expect(overlay).toContain('HTTPS_PORT: "4443"');
    expect(overlay).toContain('LAN_HTTPS_PUBLIC_PORT: "4443"');
    expect(overlay).not.toContain("${");
    expect(overlay).not.toContain('"0:');
  });
});
