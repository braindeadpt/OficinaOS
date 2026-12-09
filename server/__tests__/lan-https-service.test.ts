import "reflect-metadata";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
} from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  Pkcs10CertificateRequest,
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} from "@peculiar/x509";
import Fastify, { type FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvForTests } from "../config/env.js";
import { encryptSecret } from "../lib/crypto.js";
import {
  createLanCsr,
  ensureCloudLanKey,
  existingMaterialMode,
  getLanHttpsStatus,
  installManualLanHttpsCertificate,
  isPrivateLanIpv4,
  lanHttpsCertificateShouldIssue,
  lanHttpsDir,
  maintainLanHttps,
  reapplyLanHttpsCertificate,
  removeManualLanHttpsCertificate,
  validateManualCertificateBundle,
  verifyLanHttpsDns,
} from "../services/lan-https.service.js";
import {
  lanHttpsListenerState,
  registerLanHttpsApp,
  stopLanHttpsListener,
} from "../services/lan-https-listener.js";
import { hardenWindowsLanHttpsDirectory } from "../services/windows-lan-security.js";

// Nesta máquina o serviço OficinaOS está instalado: sem isolamento, cada teste
// corria PowerShell real (firewall e icacls do hardening), o que tornava a
// suite dependente do hospedeiro e excedia os timeouts sob carga paralela. O
// que estes testes verificam é o ciclo de vida do material TLS; a firewall e
// as ACLs continuam cobertas estaticamente pelos testes dos scripts Windows.
vi.mock("../services/windows-lan-security.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../services/windows-lan-security.js")
  >()),
  hardenWindowsLanHttpsDirectory: vi.fn(async () => undefined),
  reconcileLanHttpsFirewall: vi.fn(async () => undefined),
}));

const HOSTNAME = "localhost";
const LAN_IP = "192.168.1.20";

let tmpDir = "";
let previousEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in previousEnv)) {
    previousEnv[key] = process.env[key];
  }
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

async function webCryptoPairFromPkcs8(keyPem: string): Promise<CryptoKeyPair> {
  const keyObject = createPrivateKey(keyPem);
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    keyObject.export({ format: "der", type: "pkcs8" }),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    createPublicKey(keyObject).export({ format: "jwk" }),
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"]
  );
  return { privateKey, publicKey };
}

function newEcKeyPem(): string {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString();
}

async function makeCertificate(input: {
  expired?: boolean;
  hostname?: string;
  hostnames?: string[];
  keyPem: string;
  validDays?: number;
}): Promise<string> {
  const keys = await webCryptoPairFromPkcs8(input.keyPem);
  const now = Date.now();
  const validDays = input.validDays ?? 60;
  const notBefore = new Date(
    now - (input.expired ? 2 * 24 * 60 * 60 * 1000 : 1000)
  );
  const notAfter = input.expired
    ? new Date(now - 60_000)
    : new Date(now + validDays * 24 * 60 * 60 * 1000);
  const hostnames = input.hostnames ?? [input.hostname ?? HOSTNAME];
  const cert = await X509CertificateGenerator.createSelfSigned({
    extensions: [
      new SubjectAlternativeNameExtension(
        hostnames.map((hostname) => ({ type: "dns" as const, value: hostname }))
      ),
    ],
    keys,
    name: `CN=${hostnames[0]}`,
    notAfter,
    notBefore,
    serialNumber: Math.floor(Math.random() * 1_000_000_000).toString(16),
    signingAlgorithm: { hash: { name: "SHA-256" }, name: "ECDSA" },
  });
  return cert.toString("pem");
}

function fakePrisma(initial: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    id: "default",
    cloudApiUrl: null,
    cloudEntitlements: null,
    cloudShopTokenEncrypted: null,
    cloudSyncedAt: null,
    lanHttpsCertificatePem: null,
    lanHttpsDnsCheckedAt: null,
    lanHttpsDnsDetail: null,
    lanHttpsDnsStatus: "unknown",
    lanHttpsExpiresAt: null,
    lanHttpsHostname: null,
    lanHttpsIssuedAt: null,
    lanHttpsLastAttemptAt: null,
    lanHttpsLastError: null,
    lanHttpsLastIp: null,
    lanHttpsManualHostname: null,
    lanHttpsManualUpdatedAt: null,
    lanHttpsMode: "off",
    lanHttpsRenewAfter: null,
    ...initial,
  };
  const prisma = {
    shopSettings: {
      findUnique: vi.fn(async () => row),
      update: vi.fn(({ data }: { data: Record<string, unknown> }) => {
        for (const [key, value] of Object.entries(data)) {
          if (value !== undefined) {
            row[key] = value;
          }
        }
        return Promise.resolve(row);
      }),
    },
  };
  return { prisma, row };
}

function cloudRow(expiresAt: Date | null): Record<string, unknown> {
  return {
    cloudApiUrl: "https://cloud.test",
    cloudEntitlements: ["lan-https"],
    cloudShopTokenEncrypted: encryptSecret("shop-token-secret"),
    cloudSyncedAt: new Date(),
    lanHttpsCertificatePem: expiresAt ? "existing-public-certificate" : null,
    lanHttpsExpiresAt: expiresAt,
    lanHttpsMode: expiresAt ? "cloud" : "off",
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

beforeEach(async () => {
  previousEnv = {};
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "lan-https-test-"));
  setEnv("UPLOAD_DIR", path.join(tmpDir, "uploads"));
  setEnv("LAN_HTTPS_ADVERTISE_IP", LAN_IP);
  setEnv("HTTPS_PORT", "4443");
  setEnv("LAN_HTTPS_DIR", path.join(tmpDir, "lan-https"));
  setEnv("LAN_HTTPS_PUBLIC_PORT", undefined);
  resetEnvForTests();
});

afterEach(async () => {
  await stopLanHttpsListener({ forgetApp: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  resetEnvForTests();
  await fs.rm(tmpDir, { force: true, recursive: true });
});

describe("lan-https material local", () => {
  it("aceita só IPv4 RFC1918 para anunciar no DNS público", () => {
    for (const ip of [
      "10.0.0.2",
      "172.16.5.4",
      "172.31.255.255",
      "192.168.1.20",
    ]) {
      expect(isPrivateLanIpv4(ip)).toBe(true);
    }
    for (const ip of [
      "127.0.0.1",
      "169.254.1.1",
      "172.15.0.1",
      "172.32.0.1",
      "100.64.0.1",
      "8.8.8.8",
      "x",
    ]) {
      expect(isPrivateLanIpv4(ip)).toBe(false);
    }
  });

  it("gera chave local 0600 e um CSR só para o nome exato da loja", async () => {
    const keyPem = await ensureCloudLanKey();
    const keyPath = path.join(lanHttpsDir(), "cloud-key.pem");
    const stat = await fs.stat(keyPath);
    // Em Windows o modo POSIX não representa a proteção real: quem protege
    // o segredo é a ACL aplicada por harden-lan-https.ps1.
    if (process.platform === "win32") {
      // Em Windows a proteção real é a ACL: mesmo com o hardening isolado
      // nestes testes, o serviço tem de o invocar sobre a pasta da chave.
      expect(vi.mocked(hardenWindowsLanHttpsDirectory)).toHaveBeenCalledWith(
        path.dirname(keyPath)
      );
    } else {
      expect(stat.mode % 0o1000).toBe(0o600);
    }

    const csrPem = await createLanCsr(keyPem, "abc123.lan.oficinaos.app");
    const csr = new Pkcs10CertificateRequest(csrPem);
    expect(csr.subject).toBe("CN=abc123.lan.oficinaos.app");
    expect(csr.extensions.toString()).toContain(
      "DNS: abc123.lan.oficinaos.app"
    );
    expect(csr.extensions.toString()).not.toContain("*");
    expect(csrPem).not.toContain("PRIVATE KEY");
  });
});

describe("certificado manual da loja", () => {
  it("valida par certificado/chave, instala sem reiniciar e não devolve a chave", async () => {
    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    // ACME devolve uma cadeia PEM; a validação usa o leaf mas o ficheiro
    // TLS/API conserva a cadeia completa.
    const chainPem = certificatePem + certificatePem;
    const validated = validateManualCertificateBundle({
      certificatePem: chainPem,
      hostname: HOSTNAME,
      keyPem,
    });
    expect(validated.hostname).toBe(HOSTNAME);

    const { prisma, row } = fakePrisma();
    const status = await installManualLanHttpsCertificate(prisma as never, {
      certificatePem: chainPem,
      hostname: HOSTNAME,
      keyPem,
    });
    expect(status.mode).toBe("manual");
    expect(status.hostname).toBe(HOSTNAME);
    expect(status.url).toBe(`https://${HOSTNAME}:4443`);
    expect(JSON.stringify(status)).not.toContain(keyPem);
    expect(JSON.stringify(status)).not.toContain("PRIVATE KEY");
    const storedMode = await fs.stat(
      path.join(lanHttpsDir(), "manual-key.pem")
    );
    if (process.platform !== "win32") {
      expect(storedMode.mode % 0o1000).toBe(0o600);
    }
    expect(row.lanHttpsCertificatePem).toBe(validated.certificatePem);
  });

  it("rejeita um campo de certificado com material PEM não-certificado", async () => {
    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    expect(() =>
      validateManualCertificateBundle({
        certificatePem: `${certificatePem}${keyPem}`,
        hostname: HOSTNAME,
        keyPem,
      })
    ).toThrowError(
      expect.objectContaining({ code: "LAN_HTTPS_INVALID_CERTIFICATE" })
    );
  });

  it("preserva o hostname manual escolhido mesmo com certificado wildcard", async () => {
    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({
      hostnames: ["*.example.test"],
      keyPem,
    });
    const { prisma, row } = fakePrisma();

    await installManualLanHttpsCertificate(prisma as never, {
      certificatePem,
      hostname: "shop.example.test",
      keyPem,
    });
    expect(row.lanHttpsHostname).toBe("shop.example.test");
    expect(row.lanHttpsManualHostname).toBe("shop.example.test");

    row.lanHttpsHostname = "abc123.lan.oficinaos.app";
    row.lanHttpsMode = "cloud";
    await maintainLanHttps(prisma as never);
    expect(row.lanHttpsHostname).toBe("shop.example.test");
    expect(row.lanHttpsManualHostname).toBe("shop.example.test");
  });

  it("usa a porta pública Docker no URL e esconde-o no modo HTTP-only", async () => {
    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    const { prisma } = fakePrisma();
    await installManualLanHttpsCertificate(prisma as never, {
      certificatePem,
      hostname: HOSTNAME,
      keyPem,
    });

    setEnv("LAN_HTTPS_PUBLIC_PORT", "5443");
    resetEnvForTests();
    let status = await getLanHttpsStatus(prisma as never);
    expect(status.port).toBe(5443);
    expect(status.url).toBe(`https://${HOSTNAME}:5443`);

    setEnv("LAN_HTTPS_PUBLIC_PORT", "0");
    resetEnvForTests();
    status = await getLanHttpsStatus(prisma as never);
    expect(status.port).toBeNull();
    expect(status.url).toBeNull();
  });

  it("mantém o manual a servir até existir o primeiro certificado Pro", async () => {
    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    const { prisma, row } = fakePrisma();
    await installManualLanHttpsCertificate(prisma as never, {
      certificatePem,
      hostname: HOSTNAME,
      keyPem,
    });

    row.cloudEntitlements = ["lan-https"];
    row.cloudSyncedAt = new Date();
    row.lanHttpsMode = "cloud";

    expect(await existingMaterialMode(row as never)).toBe("manual");
  });

  it("serializa instalações concorrentes sem misturar chave e certificado", async () => {
    const keyA = newEcKeyPem();
    const keyB = newEcKeyPem();
    const certA = await makeCertificate({ keyPem: keyA });
    const certB = await makeCertificate({ keyPem: keyB });
    const { prisma } = fakePrisma();

    await Promise.all([
      installManualLanHttpsCertificate(prisma as never, {
        certificatePem: certA,
        hostname: HOSTNAME,
        keyPem: keyA,
      }),
      installManualLanHttpsCertificate(prisma as never, {
        certificatePem: certB,
        hostname: HOSTNAME,
        keyPem: keyB,
      }),
    ]);

    const dir = lanHttpsDir();
    const finalKey = await fs.readFile(
      path.join(dir, "manual-key.pem"),
      "utf8"
    );
    const finalCert = await fs.readFile(
      path.join(dir, "manual-cert.pem"),
      "utf8"
    );
    expect(() =>
      validateManualCertificateBundle({
        certificatePem: finalCert,
        hostname: HOSTNAME,
        keyPem: finalKey,
      })
    ).not.toThrow();
  });

  it("rejeita hostname que o certificado não cobre", async () => {
    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    expect(() =>
      validateManualCertificateBundle({
        certificatePem,
        hostname: "other.local",
        keyPem,
      })
    ).toThrowError(
      expect.objectContaining({ code: "LAN_HTTPS_HOSTNAME_MISMATCH" })
    );
  });

  it("só abre o listener com certificado configurado e fecha-o no modo HTTP-only", async () => {
    const port = await freePort();
    setEnv("HTTPS_PORT", String(port));
    resetEnvForTests();
    const app = Fastify({ logger: false });
    registerLanHttpsApp(app);
    const { prisma } = fakePrisma();

    expect(await reapplyLanHttpsCertificate(prisma as never)).toBe(false);
    expect(lanHttpsListenerState().listening).toBe(false);

    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    await installManualLanHttpsCertificate(prisma as never, {
      certificatePem,
      hostname: HOSTNAME,
      keyPem,
    });
    expect(lanHttpsListenerState().listening).toBe(true);
    expect(lanHttpsListenerState().certificateLoaded).toBe(true);

    setEnv("LAN_HTTPS_PUBLIC_PORT", "0");
    resetEnvForTests();
    expect(await reapplyLanHttpsCertificate(prisma as never)).toBe(false);
    expect(lanHttpsListenerState().listening).toBe(false);
    expect(lanHttpsListenerState().certificateLoaded).toBe(false);
    await app.close();
  });

  it("uma cadeia inválida no reload é recusada sem derrubar o HTTP", async () => {
    const port = await freePort();
    setEnv("HTTPS_PORT", String(port));
    resetEnvForTests();
    const app = Fastify({ logger: false });
    registerLanHttpsApp(app);
    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    const { prisma } = fakePrisma();
    await installManualLanHttpsCertificate(prisma as never, {
      certificatePem,
      hostname: HOSTNAME,
      keyPem,
    });
    expect(lanHttpsListenerState().certificateLoaded).toBe(true);

    await fs.writeFile(
      path.join(lanHttpsDir(), "manual-cert.pem"),
      `${certificatePem}\n-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----\n`,
      { mode: 0o600 }
    );

    await expect(reapplyLanHttpsCertificate(prisma as never)).resolves.toBe(
      false
    );
    expect(lanHttpsListenerState().listening).toBe(false);
    await app.close();
  });

  it("apagar o manual remove também cópias de recuperação da chave", async () => {
    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    const { prisma, row } = fakePrisma();
    await installManualLanHttpsCertificate(prisma as never, {
      certificatePem,
      hostname: HOSTNAME,
      keyPem,
    });
    const backupPath = path.join(
      lanHttpsDir(),
      "manual-key.pem.recovery-test.backup"
    );
    await fs.writeFile(backupPath, keyPem, { mode: 0o600 });

    await removeManualLanHttpsCertificate(prisma as never);

    expect(row.lanHttpsMode).toBe("off");
    expect(row.lanHttpsManualUpdatedAt).toBeNull();
    await expect(fs.stat(backupPath)).rejects.toThrow();
    await expect(
      fs.stat(path.join(lanHttpsDir(), "manual-key.pem"))
    ).rejects.toThrow();
  });

  it("apagar o fallback manual preserva os metadados Cloud quando Pro está ativo", async () => {
    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    const { prisma, row } = fakePrisma();
    await installManualLanHttpsCertificate(prisma as never, {
      certificatePem,
      hostname: HOSTNAME,
      keyPem,
    });

    row.cloudEntitlements = ["lan-https"];
    row.cloudSyncedAt = new Date();
    row.lanHttpsCertificatePem = "cloud-public-certificate";
    row.lanHttpsHostname = "abc123.lan.oficinaos.app";
    row.lanHttpsMode = "cloud";
    await removeManualLanHttpsCertificate(prisma as never);

    expect(row.lanHttpsCertificatePem).toBe("cloud-public-certificate");
    expect(row.lanHttpsHostname).toBe("abc123.lan.oficinaos.app");
    expect(row.lanHttpsMode).toBe("cloud");
    expect(row.lanHttpsManualUpdatedAt).toBeNull();
    await expect(
      fs.stat(path.join(lanHttpsDir(), "manual-key.pem"))
    ).rejects.toThrow();
  });

  it("apagar o fallback antes da primeira emissão Pro limpa metadados manuais públicos", async () => {
    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    const { prisma, row } = fakePrisma();
    await installManualLanHttpsCertificate(prisma as never, {
      certificatePem,
      hostname: HOSTNAME,
      keyPem,
    });

    row.cloudEntitlements = ["lan-https"];
    row.cloudSyncedAt = new Date();
    await removeManualLanHttpsCertificate(prisma as never);

    expect(row.lanHttpsCertificatePem).toBeNull();
    expect(row.lanHttpsHostname).toBeNull();
    expect(row.lanHttpsExpiresAt).toBeNull();
    expect(row.lanHttpsMode).toBe("cloud");
    expect(row.lanHttpsManualHostname).toBeNull();
    expect(row.lanHttpsManualUpdatedAt).toBeNull();
  });

  it("reconstrói os metadados do certificado manual ao voltar de um ciclo Pro", async () => {
    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    const { prisma, row } = fakePrisma();
    await installManualLanHttpsCertificate(prisma as never, {
      certificatePem,
      hostname: HOSTNAME,
      keyPem,
    });

    row.lanHttpsCertificatePem = "cloud-public-certificate";
    row.lanHttpsHostname = "abc123.lan.oficinaos.app";
    row.lanHttpsMode = "cloud";
    await maintainLanHttps(prisma as never);

    expect(row.lanHttpsMode).toBe("manual");
    expect(row.lanHttpsCertificatePem).toBe(`${certificatePem.trimEnd()}\n`);
    expect(row.lanHttpsHostname).toBe(HOSTNAME);
  });

  it("reconcilia os metadados manuais no reload imediato depois do ciclo Pro", async () => {
    const port = await freePort();
    setEnv("HTTPS_PORT", String(port));
    resetEnvForTests();
    const app = Fastify({ logger: false });
    registerLanHttpsApp(app);
    const keyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    const { prisma, row } = fakePrisma();
    await installManualLanHttpsCertificate(prisma as never, {
      certificatePem,
      hostname: HOSTNAME,
      keyPem,
    });

    row.lanHttpsCertificatePem = "cloud-public-certificate";
    row.lanHttpsHostname = "abc123.lan.oficinaos.app";
    row.lanHttpsMode = "cloud";

    await expect(reapplyLanHttpsCertificate(prisma as never)).resolves.toBe(
      true
    );

    expect(row.lanHttpsMode).toBe("manual");
    expect(row.lanHttpsCertificatePem).toBe(`${certificatePem.trimEnd()}
`);
    expect(row.lanHttpsHostname).toBe(HOSTNAME);
    expect(row.lanHttpsManualHostname).toBe(HOSTNAME);
  });

  it("recusa chave trocada e certificado expirado", async () => {
    const keyPem = newEcKeyPem();
    const otherKeyPem = newEcKeyPem();
    const certificatePem = await makeCertificate({ keyPem });
    expect(() =>
      validateManualCertificateBundle({
        certificatePem,
        hostname: HOSTNAME,
        keyPem: otherKeyPem,
      })
    ).toThrowError(expect.objectContaining({ code: "LAN_HTTPS_KEY_MISMATCH" }));

    const expiredPem = await makeCertificate({ expired: true, keyPem });
    expect(() =>
      validateManualCertificateBundle({
        certificatePem: expiredPem,
        hostname: HOSTNAME,
        keyPem,
      })
    ).toThrowError(
      expect.objectContaining({ code: "LAN_HTTPS_CERTIFICATE_EXPIRED" })
    );
  });
});

describe("renovação Pro pela Cloud", () => {
  function stubCloud(certificatePem: string | (() => Promise<string>)) {
    const calls: { body?: unknown; method: string; url: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL, init?: RequestInit) => {
        const textUrl = String(url);
        calls.push({
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
          method: init?.method ?? "GET",
          url: textUrl,
        });
        if (textUrl.endsWith("/shops/lan-https")) {
          return Promise.resolve(
            jsonResponse({
              available: true,
              hostname: HOSTNAME,
              ipAddress: LAN_IP,
            })
          );
        }
        if (textUrl.endsWith("/shops/lan-https/certificate")) {
          return Promise.resolve().then(async () =>
            jsonResponse({
              certificate:
                typeof certificatePem === "function"
                  ? await certificatePem()
                  : certificatePem,
              expiresAt: new Date(
                Date.now() + 60 * 24 * 60 * 60 * 1000
              ).toISOString(),
              hostname: HOSTNAME,
            })
          );
        }
        return Promise.resolve(jsonResponse({}, 500));
      })
    );
    return calls;
  }

  it("emite/renova dentro dos 30 dias usando CSR local e nunca expõe a chave", async () => {
    const keyPem = await ensureCloudLanKey();
    const certificatePem = await makeCertificate({ keyPem });
    const chainPem = certificatePem + certificatePem;
    const calls = stubCloud(chainPem);
    const expiresSoon = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
    const { prisma, row } = fakePrisma(cloudRow(expiresSoon));
    const log = {
      warn: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
    } as unknown as FastifyBaseLogger;

    expect(lanHttpsCertificateShouldIssue(row as never)).toBe(true);
    await maintainLanHttps(prisma as never, log);

    const issueCall = calls.find((call) =>
      call.url.endsWith("/shops/lan-https/certificate")
    );
    expect(issueCall?.method).toBe("POST");
    const csrBody = issueCall?.body as { csr?: string };
    const csr = new Pkcs10CertificateRequest(csrBody.csr ?? "");
    expect(csr.subject).toBe(`CN=${HOSTNAME}`);
    expect(row.lanHttpsMode).toBe("cloud");
    expect(row.lanHttpsCertificatePem).toBe(chainPem);

    const status = await getLanHttpsStatus(prisma as never);
    expect(JSON.stringify(status)).not.toContain(keyPem);
    expect(JSON.stringify(status)).not.toContain("PRIVATE KEY");
    for (const mock of [log.warn, log.error, log.info]) {
      for (const call of (mock as ReturnType<typeof vi.fn>).mock.calls) {
        expect(JSON.stringify(call)).not.toContain(keyPem);
      }
    }
  });

  it("não renova quando faltam mais de 30 dias", async () => {
    const keyPem = await ensureCloudLanKey();
    const certificatePem = await makeCertificate({ keyPem });
    const calls = stubCloud(certificatePem);
    const expiresLater = new Date(Date.now() + 40 * 24 * 60 * 60 * 1000);
    const { prisma, row } = fakePrisma(cloudRow(expiresLater));
    row.lanHttpsCertificatePem = certificatePem;
    row.lanHttpsHostname = HOSTNAME;
    await fs.writeFile(
      path.join(lanHttpsDir(), "cloud-cert.pem"),
      certificatePem,
      "utf8"
    );

    expect(lanHttpsCertificateShouldIssue(row as never)).toBe(false);
    await maintainLanHttps(prisma as never);
    expect(
      calls.some((call) => call.url.endsWith("/shops/lan-https/certificate"))
    ).toBe(false);
  });

  it("reemite quando a BD diz 40 dias mas o volume local perdeu a chave/certificado", async () => {
    await ensureCloudLanKey();
    const previousKey = newEcKeyPem();
    const previousCertificate = await makeCertificate({ keyPem: previousKey });
    let regeneratedCertificate = "";
    const calls = stubCloud(async () => {
      const regeneratedKey = await fs.readFile(
        path.join(lanHttpsDir(), "cloud-key.pem"),
        "utf8"
      );
      regeneratedCertificate = await makeCertificate({
        keyPem: regeneratedKey,
      });
      return regeneratedCertificate;
    });
    const expiresLater = new Date(Date.now() + 40 * 24 * 60 * 60 * 1000);
    const { prisma, row } = fakePrisma(cloudRow(expiresLater));
    row.lanHttpsCertificatePem = previousCertificate;
    row.lanHttpsHostname = HOSTNAME;
    await fs.unlink(path.join(lanHttpsDir(), "cloud-key.pem"));

    expect(lanHttpsCertificateShouldIssue(row as never)).toBe(false);
    await maintainLanHttps(prisma as never);
    expect(
      calls.some((call) => call.url.endsWith("/shops/lan-https/certificate"))
    ).toBe(true);
    expect(regeneratedCertificate).toContain("BEGIN CERTIFICATE");
    expect(row.lanHttpsCertificatePem).toBe(regeneratedCertificate);
    expect(row.lanHttpsLastError).toBeNull();
  });

  it("não adia emissão quando o hostname Cloud mudou após novo pairing", () => {
    const expiresLater = new Date(Date.now() + 40 * 24 * 60 * 60 * 1000);
    const { row } = fakePrisma(cloudRow(expiresLater));
    row.lanHttpsCertificatePem = "existing-public-certificate";
    row.lanHttpsHostname = "old123.lan.oficinaos.app";

    expect(
      lanHttpsCertificateShouldIssue(
        row as never,
        Date.now(),
        "new456.lan.oficinaos.app"
      )
    ).toBe(true);
  });

  it("certificado expirado não é carregado e o listener HTTP existente continua", async () => {
    const keyPem = await ensureCloudLanKey();
    const expiredPem = await makeCertificate({ expired: true, keyPem });
    await fs.writeFile(
      path.join(lanHttpsDir(), "cloud-cert.pem"),
      expiredPem,
      "utf8"
    );
    const { prisma } = fakePrisma(cloudRow(new Date(Date.now() - 1000)));

    const httpServer = http.createServer((_req, res) => {
      res.end("ok");
    });
    await new Promise<void>((resolve) =>
      httpServer.listen(0, "127.0.0.1", resolve)
    );
    try {
      const loaded = await reapplyLanHttpsCertificate(prisma as never);
      expect(loaded).toBe(false);
      const address = httpServer.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(await response.text()).toBe("ok");
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});

describe("verificação DNS local", () => {
  it("compara o A resolvido com o IPv4 privado esperado", async () => {
    const okLookup = vi.fn(async () => ({ address: LAN_IP, family: 4 }));
    await expect(
      verifyLanHttpsDns(HOSTNAME, LAN_IP, okLookup as never)
    ).resolves.toEqual({ detail: LAN_IP, status: "ok" });

    const wrongLookup = vi.fn(async () => ({
      address: "192.168.1.99",
      family: 4,
    }));
    const wrong = await verifyLanHttpsDns(
      HOSTNAME,
      LAN_IP,
      wrongLookup as never
    );
    expect(wrong.status).toBe("fail");
    expect(wrong.detail).toContain("MISMATCH");
  });
});
