import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const newItemPgData = /New-Item[^\n]*\$pgData/;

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

  it("não pré-cria a pasta de dados antes do initdb e fecha-a depois", () => {
    const setup = repoFile("installer/setup-service.ps1");
    const antesInitdb = setup.slice(0, setup.indexOf("initdb.exe"));
    // O initdb larga o grupo Administrators do token no arranque (design do
    // PostgreSQL no Windows) — uma pasta pré-criada e fechada a Administrators
    // deixa-o de fora: "could not access directory: Permission denied".
    expect(antesInitdb).not.toMatch(newItemPgData);
    // No Windows o initdb não revoga permissões — o lockdown tem de correr
    // depois de o cluster existir, senão herda a leitura a Users do ProgramData.
    const lockdown = setup.indexOf("icacls.exe $pgData /inheritance:r");
    expect(lockdown).toBeGreaterThan(setup.indexOf("initdb.exe"));
  });
});
