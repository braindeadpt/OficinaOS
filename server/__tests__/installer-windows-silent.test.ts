import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const newItemPgData = /New-Item[^\n]*\$pgData/;
const lineSplit = /\r?\n/;
// O instalador usa interpolacao PowerShell "${inh}F" dentro dos grants —
// construido aqui por concatenacao para o lint nao confundir com um
// placeholder de template literal acidental numa string normal.
const dollar = String.fromCharCode(36);
const inhGrant = `${dollar}{inh}F`;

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

  it("inicializa e configura o PostgreSQL antes de fechar a pasta de dados", () => {
    const setup = repoFile("installer/setup-service.ps1");
    const initdb = setup.indexOf("initdb.exe");
    const antesInitdb = setup.slice(0, initdb);
    // O initdb larga o grupo Administrators do token no arranque (design do
    // PostgreSQL no Windows) — uma pasta pré-criada e fechada a Administrators
    // deixa-o de fora: "could not access directory: Permission denied".
    expect(antesInitdb).not.toMatch(newItemPgData);
    const configure = setup.indexOf(
      String.raw`Add-Content "$pgData\postgresql.conf"`
    );
    expect(configure).toBeGreaterThan(initdb);
    // No Windows o initdb não revoga permissões — o lockdown tem de correr
    // depois de o cluster existir, senão herda a leitura a Users do ProgramData.
    const lockdown = setup.indexOf("Get-ChildItem $pgData -Recurse -Force");
    expect(lockdown).toBeGreaterThan(configure);
    // E depois do último write do próprio script — a migração trust reescreve
    // o pg_hba.conf já com o serviço a correr. Na VM de CI o lockdown aplicado
    // antes destes writes matou o Add-Content com "Access denied" (exit 1).
    expect(lockdown).toBeGreaterThan(setup.indexOf("WriteAllLines($hba"));
    // Um único lockdown: um segundo icacls mais cedo no script fecha a pasta
    // antes dos writes acima e reproduz o mesmo erro.
    expect(setup.match(/Get-ChildItem \$pgData -Recurse/g)).toHaveLength(1);
    // (OI)(CI) são flags de propagação de diretório: aplicadas a ficheiros
    // (o icacls /t antigo fazia isso a tudo) geram ACEs ineficazes — DACLs
    // vazias em todo o cluster e o postgres deixa de ler os próprios ficheiros
    // ("server closed the connection unexpectedly"). Diretórios levam herança,
    // ficheiros levam F simples; os SIDs são usados porque os nomes são
    // localizados (Administradores em pt-PT) e não resolvem no icacls.
    expect(setup).toContain(
      "if ($item.PSIsContainer) { '(OI)(CI)' } else { '' }"
    );
    expect(setup).toContain(`"*S-1-5-32-544:${inhGrant}`);
    expect(setup).toContain(`"*S-1-5-18:${inhGrant}`);
    expect(setup).toContain(`"*S-1-5-20:${inhGrant}`);
    // E nenhum icacls /t recursivo sobre o pgData — o /t aplica as flags de
    // diretório também aos ficheiros, que era o bug.
    const pgDataLines = setup
      .split(lineSplit)
      .filter((l) => l.includes("$pgData") && l.includes("/t"));
    expect(pgDataLines).toHaveLength(0);
    // Lockdown verificado: um icacls falho em silencio foi o que escondeu o
    // bug em produção — falhas têm de contar e parar o servico exposto.
    expect(setup).toContain("if ($LASTEXITCODE -ne 0) { $aclFailures++ }");
    expect(setup).toContain("Stop-Service $svcDb -Force");
    expect(setup.indexOf("$aclFailures -gt 0")).toBeGreaterThan(lockdown);
  });
});
