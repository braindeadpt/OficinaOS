import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const newItemPgData = /New-Item[^\n]*\$pgData/;
const lineSplit = /\r?\n/;

// O instalador usa interpolacao PowerShell dentro dos grants — construido
// aqui por concatenacao para o lint nao confundir com um placeholder de
// template literal acidental numa string normal.
const dollar = String.fromCharCode(36);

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
    const lockdown = setup.indexOf("Protect-TreeAcl $pgData");
    expect(lockdown).toBeGreaterThan(configure);
    // E depois do último write do próprio script — a migração trust reescreve
    // o pg_hba.conf já com o serviço a correr. Na VM de CI o lockdown aplicado
    // antes destes writes matou o Add-Content com "Access denied" (exit 1).
    expect(lockdown).toBeGreaterThan(setup.indexOf("WriteAllLines($hba"));
    // Um único lockdown do cluster.
    expect(setup.match(/Protect-TreeAcl \$pgData/g)).toHaveLength(1);
    // (OI)(CI) são flags de propagação de diretório: aplicadas a ficheiros
    // (o icacls /t antigo fazia isso a tudo) geram ACEs ineficazes — DACLs
    // vazias em todo o cluster e o postgres deixa de ler os próprios ficheiros
    // ("server closed the connection unexpectedly"). O Protect-TreeAcl aplica
    // herança a diretórios e direitos simples a ficheiros, com SIDs porque os
    // nomes são localizados (Administradores em pt-PT) e não resolvem no icacls.
    expect(setup).toContain("function Protect-TreeAcl");
    // @() obrigatório: com exatamente um filho (um único dump em backups\,
    // por exemplo) o Get-ChildItem devolve escalar e o + vira op_Addition —
    // falhou assim na primeira simulação de upgrade na VM.
    expect(setup).toContain("@(Get-ChildItem $Path -Recurse -Force)");
    expect(setup).toContain(
      "if ($item.PSIsContainer) { '(OI)(CI)' } else { '' }"
    );
    expect(setup).toContain(`"*${dollar}{s}:${dollar}{inh}${dollar}{Rights}"`);
    // E nenhum icacls /t recursivo com inheritance:r em lado nenhum — o /t
    // aplica as flags de diretório também aos ficheiros, que era o bug.
    const brokenLines = setup
      .split(lineSplit)
      .filter((l) => !l.trimStart().startsWith("#"))
      .filter((l) => l.includes("/inheritance:r") && l.includes("/t"));
    expect(brokenLines).toHaveLength(0);
    // backups\ e lan-https\ usam o mesmo helper com reset — num upgrade já
    // têm ficheiros (dumps, chave TLS) e o padrão antigo deixava-os ilegíveis.
    expect(setup).toContain("$dataAclFails += Protect-TreeAcl $d");
    expect(setup).toContain("if ($dataAclFails -gt 0)");
    // Lockdown verificado: um icacls falho em silencio foi o que escondeu o
    // bug em produção — falhas têm de contar e parar o servico exposto.
    expect(setup).toContain("if ($LASTEXITCODE -ne 0) { $failures++ }");
    expect(setup).toContain("Stop-Service $svcDb -Force");
    expect(setup.indexOf("$aclFailures -gt 0")).toBeGreaterThan(lockdown);
    // O serviço só fica ativo depois do lockdown verificado: o arranque final
    // vem depois da verificação, e a migração trust — a única que arranca
    // antes — para o serviço antes do lockdown.
    const finalStart = setup.lastIndexOf("Start-Service -Name $svcDb");
    expect(finalStart).toBeGreaterThan(setup.indexOf("$aclFailures -gt 0"));
    const migrationStop = setup.indexOf(
      "Stop-Service $svcDb -Force",
      setup.indexOf("WriteAllLines($hba")
    );
    expect(migrationStop).toBeGreaterThan(setup.indexOf("WriteAllLines($hba"));
    expect(migrationStop).toBeLessThan(lockdown);
  });

  it("protege app.env antes de escrever qualquer segredo", () => {
    const setup = repoFile("installer/setup-service.ps1");
    // O ficheiro é criado vazio e a ACL restrita aplicada antes do primeiro
    // WriteAllText — escrever num ficheiro existente preserva a DACL, e o
    // Program Files herdado dava leitura a Users até ao icacls tardio.
    const createEmpty = setup.indexOf("New-Item -ItemType File -Path $envPath");
    const restrict = setup.indexOf("icacls.exe $envPath /inheritance:r");
    const firstWrite = setup.indexOf("WriteAllText($envPath");
    expect(createEmpty).toBeGreaterThan(-1);
    expect(restrict).toBeGreaterThan(createEmpty);
    expect(firstWrite).toBeGreaterThan(restrict);
    // E a proteção falha a instalação — nunca se escrevem segredos num
    // ficheiro cuja ACL não foi aplicada.
    expect(setup).toContain(
      "Falha ao proteger app\\.env antes de escrever segredos"
    );
    expect(restrict).toBeLessThan(setup.indexOf("$envContent ="));
    // A ACL usa SIDs — os nomes são localizados (Administradores em pt-PT) e
    // não resolvem no icacls, que era porque nada era aplicado em produção.
    expect(setup).toContain('"*S-1-5-32-544:F"');
    expect(setup).toContain('"*S-1-5-18:F"');
    expect(setup).not.toContain(
      'icacls.exe $envPath /inheritance:r /grant "Administrators:F"'
    );
    // E é verificada depois de aplicada: DACL protegida e apenas os
    // principais esperados — sem isto uma falha parcial passava em silêncio.
    expect(setup).toContain("$envAcl.AreAccessRulesProtected");
    expect(setup).toContain("[System.Security.Principal.SecurityIdentifier]");
    expect(setup).toContain(
      "ACL do app\\.env nao ficou restrita aos principais esperados"
    );
    // Recuperação de retry: se uma tentativa abortar depois de criar o
    // ficheiro vazio (ex.: falha de ACL), $envExisted verdadeiro saltava a
    // geração para sempre — vazio tem de contar como inexistente.
    expect(setup).toContain("(Get-Item $envPath).Length -gt 0");
  });
});
