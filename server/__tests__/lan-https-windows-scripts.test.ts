import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function repoFile(name: string): string {
  return readFileSync(new URL(`../../${name}`, import.meta.url), "utf8");
}

describe("scripts Windows do HTTPS LAN", () => {
  it("o instalador cria só a regra HTTP e limpa a HTTPS antes do arranque", () => {
    const setup = repoFile("installer/setup-service.ps1");
    expect(setup).toContain(
      "-LocalPort 4000 -Program $bun -Action Allow -Profile Private,Domain"
    );
    expect(setup).not.toContain("-LocalPort 4000 -Action Allow -Profile Any");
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
    expect(httpRemovals[0]?.index).toBeLessThan(
      install.indexOf('New-NetFirewallRule -DisplayName "OficinaOS"')
    );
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
    expect(script).toContain("SetAccessRuleProtection($true, $false)");
    expect(script).toContain("FileSystemAccessRule");
    expect(script).toContain("WindowsIdentity]::GetCurrent().User");
    expect(script).toContain('SecurityIdentifier]"S-1-5-18"');
    expect(script).toContain('SecurityIdentifier]"S-1-5-32-544"');
    expect(script).not.toContain("Users:(OI)(CI)");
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

  it("o workflow Windows corre a prova real dos dois scripts", () => {
    const workflow = repoFile(".github/workflows/updater-check.yml");
    expect(workflow).toContain("scripts/lan-https-firewall.ps1");
    expect(workflow).toContain("scripts/harden-lan-https.ps1");
    expect(workflow).toContain("scripts\\lan-https-windows-security.test.ps1");
  });
});
