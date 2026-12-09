import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function repoFile(name: string): string {
  return readFileSync(new URL(`../../${name}`, import.meta.url), "utf8");
}

describe("instalador Windows silencioso", () => {
  it("gera segredos com uma API compatível com Windows PowerShell 5.1", () => {
    const setup = repoFile("installer/setup-service.ps1");
    expect(setup).toContain(
      "[System.Security.Cryptography.RandomNumberGenerator]::Create()"
    );
    expect(setup).not.toContain(
      "[System.Security.Cryptography.RandomNumberGenerator]::new()"
    );
    expect(setup).not.toContain("New-TemporaryFile");
  });

  it("não lança o tray nem o browser numa instalação silenciosa", () => {
    const iss = repoFile("installer/oficinaos.iss");
    expect(iss).toContain(
      "Flags: postinstall shellexec skipifsilent unchecked"
    );
    expect(iss).toContain(
      "if FileExists(TrayExe) and (not WizardSilent()) then"
    );
  });

  it("inclui o runtime VC++ necessário ao PostgreSQL no bundle portátil", () => {
    const release = repoFile(".github/workflows/release.yml");
    for (const dll of [
      "vcruntime140.dll",
      "vcruntime140_1.dll",
      "msvcp140.dll",
    ]) {
      expect(release).toContain(`'${dll}'`);
    }
    expect(release).toContain(String.raw`Join-Path "$b\pgsql\bin" $dll`);
  });
});
