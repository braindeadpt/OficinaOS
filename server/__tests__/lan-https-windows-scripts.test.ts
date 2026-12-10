import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function repoFile(name: string): string {
  return readFileSync(new URL(`../../${name}`, import.meta.url), "utf8");
}

describe("scripts Windows do HTTPS LAN", () => {
  it("o instalador cria só a regra HTTP e limpa a HTTPS antes do arranque", () => {
    const setup = repoFile("installer/setup-service.ps1");
    expect(setup).toContain(
      "-LocalPort 4000 -Action Allow -Profile Private,Domain | Out-Null"
    );
    expect(setup).not.toContain("-Program $bun");
    expect(setup).not.toContain("-LocalPort 4000,4443");

    const install = setup.slice(setup.indexOf("& $winsw install"));
    const removals = [
      ...install.matchAll(
        /^Remove-NetFirewallRule -DisplayName "OficinaOS HTTPS LAN"/gm
      ),
    ];
    expect(removals).toHaveLength(1);
    expect(removals[0]?.index).toBeLessThan(
      install.indexOf("Start-Service -Name $svcApp")
    );

    const httpRemovals = [
      ...install.matchAll(
        /^Remove-NetFirewallRule -DisplayName "OficinaOS" -ErrorAction/gm
      ),
    ];
    expect(httpRemovals).toHaveLength(1);
    const createHttpIndex = install.indexOf(
      'New-NetFirewallRule -DisplayName "OficinaOS"'
    );
    expect(httpRemovals[0]?.index).toBeLessThan(createHttpIndex);
    expect(createHttpIndex).toBeLessThan(
      install.indexOf("Start-Service -Name $svcApp")
    );
  });

  it("o arranque reconcilia a regra HTTP com o executável real do processo", () => {
    const service = repoFile("server/services/windows-lan-security.ts");
    expect(service).toContain("reconcileOficinaHttpFirewall");
    expect(service).toContain('"OficinaOS"');
    expect(service).toContain("process.execPath");

    const index = repoFile("server/index.ts");
    expect(index).toContain("reconcileOficinaHttpFirewall(env.PORT)");
  });

  it("a regra 4443 dinâmica é por executável e nunca inclui Public", () => {
    const script = repoFile("scripts/lan-https-firewall.ps1");
    expect(script).toContain("-LocalPort $Port -Program $Program");
    expect(script).toContain("-Profile Private,Domain");
    expect(script).not.toContain("-Profile Any");
    expect(script).toContain("Remove-NetFirewallRule -DisplayName $RuleName");
  });

  it("a ACL portátil remove herança/alargamentos antes da chave ser escrita", () => {
    const script = repoFile("scripts/harden-lan-https.ps1");
    expect(script).toContain(
      "Test-Path -LiteralPath $Path -PathType Container"
    );
    expect(script).toContain('"/inheritance:r"');
    expect(script).toContain('"/grant:r"');
    expect(script).toContain("WindowsIdentity]::GetCurrent().User");
    expect(script).toContain('SecurityIdentifier]"S-1-5-18"');
    expect(script).toContain('SecurityIdentifier]"S-1-5-32-544"');
    expect(script).not.toContain("Users:(OI)(CI)");
    // Dois passes: os grants fora da lista caem antes de qualquer deny ser
    // removido, para nenhum estado intermedio alargar o acesso efetivo.
    expect(script.indexOf('"/remove:g"')).toBeGreaterThan(-1);
    expect(script.indexOf('"/remove:g"')).toBeLessThan(
      script.indexOf('"/remove:d"')
    );
    // Verificação final exata: depois da limpeza a ACL é lida de volta e o
    // hardening falha se sobrar qualquer principal fora da lista, qualquer
    // negação ou herança ativa — nunca reporta uma proteção que não existe.
    expect(script).toContain("Assert-LanHttpsAclExact $Target");
    expect(script.indexOf('"/remove:d"')).toBeLessThan(
      script.indexOf("Assert-LanHttpsAclExact $Target")
    );
    expect(script).toContain("GetAccessRules($true, $true");
    expect(script).toContain("AreAccessRulesProtected");
    // Limpeza independente por item: uma asserção falhada no diretório não
    // pode deixar uma chave existente permissiva por limpar — as falhas são
    // agregadas e o hardening falha só no fim, com todas elas.
    expect(script).toContain("$aclErrors += $_.Exception.Message");
    expect(script).toContain("hardening ACL falhou em {0} itens");
    expect(script.indexOf("Protect-LanHttpsDirectory $Path")).toBeLessThan(
      script.indexOf("Get-ChildItem -LiteralPath $Path -Recurse")
    );
    expect(
      script.indexOf("Get-ChildItem -LiteralPath $Path -Recurse")
    ).toBeLessThan(script.indexOf("$aclErrors.Count -gt 0"));
  });

  it("a escrita da chave e o ciclo TLS chamam as proteções Windows", () => {
    const service = repoFile("server/services/lan-https.service.ts");
    expect(service).toContain(
      "await hardenWindowsLanHttpsDirectory(path.dirname(filePath))"
    );

    const listener = repoFile("server/services/lan-https-listener.ts");
    expect(listener).toContain("reconcileWindowsFirewall(false)");
    expect(listener).toContain(
      "reconcileWindowsFirewall(listening && certificateLoaded)"
    );
  });

  it("a prova real Windows faz skip local e falha em CI sem elevação/privilégio", () => {
    const probe = repoFile("scripts/lan-https-windows-security.test.ps1");
    expect(probe).toContain("if (-not (Test-Administrator))");
    expect(probe).toContain(
      "if (-not (Test-ProcessPrivilege 'SeSecurityPrivilege'))"
    );
    expect(probe).toContain("SKIP firewall/ACL");
    expect(probe).toContain("function Test-ContinuousIntegration");
    expect(probe).toContain("$env:CI -eq 'true'");
    expect(probe).toContain("$env:GITHUB_ACTIONS -eq 'true'");
    expect(probe).toContain("em CI a prova real é obrigatória");
    expect(probe).toContain("exit 1");
  });

  it("o workflow Windows corre a prova real dos dois scripts", () => {
    const workflow = repoFile(".github/workflows/updater-check.yml");
    expect(workflow).toContain("scripts/lan-https-firewall.ps1");
    expect(workflow).toContain("scripts/harden-lan-https.ps1");
    expect(workflow).toContain("scripts\\lan-https-windows-security.test.ps1");
  });
});
