import { describe, expect, it } from "vitest";
import {
  hardenWindowsLanHttpsDirectory,
  reconcileLanHttpsFirewall,
  reconcileOficinaHttpFirewall,
} from "../services/windows-lan-security.js";

interface ExecCall {
  args: readonly string[];
  file: string;
}

function execRecorder() {
  const calls: ExecCall[] = [];
  return {
    calls,
    execFile: (file: string, args: readonly string[]) => {
      calls.push({ args, file });
      return Promise.resolve();
    },
  };
}

describe("windows LAN security", () => {
  it("não corre fora de Windows", async () => {
    const { calls, execFile } = execRecorder();
    await hardenWindowsLanHttpsDirectory("C:\\oficinaos\\data\\lan-https", {
      execFile,
      platform: "linux",
    });
    await reconcileLanHttpsFirewall(true, 4443, {
      execFile,
      installMode: "service",
      platform: "linux",
    });
    expect(calls).toEqual([]);
  });

  it("fecha a ACL portátil através do script PowerShell antes de cada escrita", async () => {
    const { calls, execFile } = execRecorder();
    const dir = "C:\\oficinaos\\data\\lan-https-acl-test";
    const deps = {
      cwd: "C:\\oficinaos\\app",
      execFile,
      platform: "win32" as const,
    };
    await hardenWindowsLanHttpsDirectory(dir, deps);
    await hardenWindowsLanHttpsDirectory(dir, deps);

    // Sem cache de sucesso: se o diretório for recriado, a ACL tem de voltar
    // a ser aplicada antes da próxima chave.
    expect(calls).toHaveLength(2);
    expect(calls[0]?.file).toBe("powershell.exe");
    expect(calls[0]?.args).toEqual([
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\oficinaos\\app\\scripts\\harden-lan-https.ps1",
      "-Path",
      dir,
    ]);
  });

  it("cria a regra 4443 só no modo serviço e limitada ao executável", async () => {
    const { calls, execFile } = execRecorder();
    await reconcileLanHttpsFirewall(true, 4443, {
      cwd: "C:\\Program Files\\OficinaOS\\app",
      execFile,
      execPath: "C:\\Program Files\\OficinaOS\\bun\\bun.exe",
      installMode: "service",
      platform: "win32",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe("powershell.exe");
    expect(calls[0]?.args).toEqual([
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\Program Files\\OficinaOS\\app\\scripts\\lan-https-firewall.ps1",
      "-Enable",
      "-Port",
      "4443",
      "-Program",
      "C:\\Program Files\\OficinaOS\\bun\\bun.exe",
    ]);
  });

  it("reconcilia a regra 4000 com o executável real do processo", async () => {
    const { calls, execFile } = execRecorder();
    const listenerExe = "C:\\Windows\\SystemTemp\\bun-node-abc123\\bun.exe";
    await reconcileOficinaHttpFirewall(4000, {
      cwd: "C:\\Program Files\\OficinaOS\\app",
      execFile,
      execPath: listenerExe,
      installMode: "service",
      platform: "win32",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe("powershell.exe");
    expect(calls[0]?.args).toEqual([
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\Program Files\\OficinaOS\\app\\scripts\\lan-https-firewall.ps1",
      "-Enable",
      "-Port",
      "4000",
      "-Program",
      listenerExe,
      "-RuleName",
      "OficinaOS",
    ]);
  });

  it("remove a regra no modo serviço quando o HTTPS é desligado", async () => {
    const { calls, execFile } = execRecorder();
    await reconcileLanHttpsFirewall(false, 4443, {
      cwd: "C:\\Program Files\\OficinaOS\\app",
      execFile,
      execPath: "C:\\Program Files\\OficinaOS\\bun\\bun.exe",
      installMode: "service",
      platform: "win32",
    });
    expect(calls[0]?.args).toContain("-Disable");
  });

  it("não tenta alterar a firewall no modo portátil", async () => {
    const { calls, execFile } = execRecorder();
    await reconcileLanHttpsFirewall(true, 4443, {
      execFile,
      installMode: "portable",
      platform: "win32",
    });
    await reconcileOficinaHttpFirewall(4000, {
      execFile,
      installMode: "portable",
      platform: "win32",
    });
    expect(calls).toEqual([]);
  });
});
