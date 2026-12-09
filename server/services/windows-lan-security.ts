import { execFile as execFileCallback } from "node:child_process";
import path from "node:path";
import { detectInstallMode, type InstallMode } from "./update.service.js";

/**
 * Windows-only hardening for LAN HTTPS. POSIX mode bits do not change ACLs on
 * Windows, and the host firewall must follow the actual TLS lifecycle. Both
 * operations are PowerShell scripts shipped inside app\scripts so in-app
 * updates carry the same implementation that tests exercise.
 */
type ExecFileAsync = (file: string, args: readonly string[]) => Promise<void>;

export interface WindowsLanSecurityDeps {
  cwd?: string;
  execFile?: ExecFileAsync;
  execPath?: string;
  installMode?: InstallMode;
  platform?: NodeJS.Platform;
}

const defaultExecFile: ExecFileAsync = (file, args) =>
  new Promise((resolve, reject) => {
    execFileCallback(
      file,
      [...args],
      { windowsHide: true },
      (err, _stdout, stderr) => {
        if (err) {
          reject(
            new Error(
              stderr?.trim() || err.message || `falha ao executar ${file}`
            )
          );
        } else {
          resolve();
        }
      }
    );
  });

function joinForPlatform(
  platform: NodeJS.Platform,
  ...parts: string[]
): string {
  return platform === "win32" ? path.win32.join(...parts) : path.join(...parts);
}

function scriptPath(
  name: string,
  platform: NodeJS.Platform,
  cwd: string
): string {
  return joinForPlatform(platform, cwd, "scripts", name);
}

const aclInFlight = new Map<string, Promise<void>>();

/** Apply the portable/service NTFS ACL before every key write. There is no
 * success cache: a recreated directory must not inherit a permissive ACL just
 * because an older directory with the same path was hardened earlier. */
export async function hardenWindowsLanHttpsDirectory(
  dir: string,
  deps: WindowsLanSecurityDeps = {}
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") {
    return;
  }
  const normalized = path.win32.normalize(dir).toLowerCase();
  const existing = aclInFlight.get(normalized);
  if (existing) {
    return await existing;
  }
  const cwd = deps.cwd ?? process.cwd();
  const script = scriptPath("harden-lan-https.ps1", platform, cwd);
  const run = deps.execFile ?? defaultExecFile;
  const task = run("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    script,
    "-Path",
    dir,
  ]).finally(() => {
    aclInFlight.delete(normalized);
  });
  aclInFlight.set(normalized, task);
  await task;
}

let detectedInstallMode: InstallMode | null = null;
let firewallQueue: Promise<void> = Promise.resolve();

function serviceInstallMode(deps: WindowsLanSecurityDeps): InstallMode {
  if (deps.installMode) {
    return deps.installMode;
  }
  if (!detectedInstallMode) {
    detectedInstallMode = detectInstallMode();
  }
  return detectedInstallMode;
}

/** Reconcile the dynamic TCP 4443 firewall rule with the live TLS state. Only
 * service mode can/should touch the host firewall; portable mode is normally
 * unelevated and the first inbound connection uses the standard Windows prompt. */
export async function reconcileLanHttpsFirewall(
  enabled: boolean,
  port: number,
  deps: WindowsLanSecurityDeps = {}
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32" || serviceInstallMode(deps) !== "service") {
    return;
  }
  const cwd = deps.cwd ?? process.cwd();
  const script = scriptPath("lan-https-firewall.ps1", platform, cwd);
  const program = deps.execPath ?? process.execPath;
  const run = deps.execFile ?? defaultExecFile;
  const action = enabled ? "-Enable" : "-Disable";
  const task = firewallQueue.then(() =>
    run("powershell.exe", [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
      action,
      "-Port",
      String(port),
      "-Program",
      program,
    ])
  );
  firewallQueue = task.catch(() => undefined);
  await task;
}

/** Reconcile the permanent HTTP rule with the executable image that really
 * opened the listener. The installer cannot know that path: on Windows a
 * nested `bun` started by start:prod can be a temporary copy instead of the
 * bundled bun.exe, so the running server passes process.execPath here. */
export async function reconcileOficinaHttpFirewall(
  port: number,
  deps: WindowsLanSecurityDeps = {}
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32" || serviceInstallMode(deps) !== "service") {
    return;
  }
  const cwd = deps.cwd ?? process.cwd();
  const script = scriptPath("lan-https-firewall.ps1", platform, cwd);
  const program = deps.execPath ?? process.execPath;
  const run = deps.execFile ?? defaultExecFile;
  const task = firewallQueue.then(() =>
    run("powershell.exe", [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
      "-Enable",
      "-Port",
      String(port),
      "-Program",
      program,
      "-RuleName",
      "OficinaOS",
    ])
  );
  firewallQueue = task.catch(() => undefined);
  await task;
}
