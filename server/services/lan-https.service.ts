import "reflect-metadata";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  X509Certificate,
} from "node:crypto";
import dns from "node:dns/promises";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import tls from "node:tls";
import type { PrismaClient } from "@generated/client";
import {
  Pkcs10CertificateRequestGenerator,
  SubjectAlternativeNameExtension,
} from "@peculiar/x509";
import type { FastifyBaseLogger } from "fastify";
import { AppError } from "../../shared/errors/app-error.js";
import { ipv4Octets } from "../../shared/utils/ip-address.js";
import { loadEnv } from "../config/env.js";
import { decryptSecret } from "../lib/crypto.js";
import { lanIpv4Addresses } from "../lib/mdns.js";
import { isModuleEnabled } from "../utils/modules.js";
import { cloudFetch, errorMessage } from "./cloud.service.js";
import {
  clearLanHttpsCertificate,
  lanHttpsListenerState,
  updateLanHttpsCertificate,
} from "./lan-https-listener.js";

const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;
const RETRY_ISSUANCE_MS = 24 * 60 * 60 * 1000;
const LAN_DIR_NAME = "lan-https";
const CLOUD_KEY = "cloud-key.pem";
const CLOUD_CERT = "cloud-cert.pem";
const MANUAL_KEY = "manual-key.pem";
const MANUAL_CERT = "manual-cert.pem";
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const CN_RE = /(?:^|,)CN=([^,\n]+)/;
const FIRST_CERTIFICATE_RE =
  /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;

type ShopSettingsRow = NonNullable<
  Awaited<ReturnType<PrismaClient["shopSettings"]["findUnique"]>>
>;

export interface LanHttpsPublicStatus {
  certificateIssuedAt: string | null;
  certificateValidUntil: string | null;
  configuredMode: string;
  dns: {
    checkedAt: string | null;
    detail: string | null;
    status: string;
  };
  hostname: string | null;
  httpPort: number;
  ipAddress: string | null;
  lastError: string | null;
  listener: {
    certificateExpiresAt: string | null;
    certificateLoaded: boolean;
    listening: boolean;
    port: number;
  };
  manualConfigured: boolean;
  mode: "cloud" | "manual" | "off";
  moduleEnabled: boolean;
  port: number;
  renewAfter: string | null;
  url: string | null;
}

function envOrDefault() {
  return loadEnv();
}

export function lanHttpsDir(env = envOrDefault()): string {
  if (env.LAN_HTTPS_DIR?.trim()) {
    return path.resolve(env.LAN_HTTPS_DIR);
  }
  // Diretório privado ao lado de UPLOAD_DIR — nunca dentro dele. Mesmo com a
  // allowlist atual de uploads-static, a raiz de uploads é uma pasta servida;
  // chaves privadas não podem viver nessa árvore nem em backups/exportações.
  const uploadRoot = path.resolve(env.UPLOAD_DIR);
  const uploadParent = path.dirname(uploadRoot);
  // Portable Windows: app\uploads é substituído no update, enquanto data\ é
  // a única árvore preservada. Instalações antigas sem LAN_HTTPS_DIR têm de
  // cair aqui automaticamente — perder a chave gastaria emissões ACME.
  const bundleData = path.join(path.dirname(uploadParent), "data");
  if (
    path.basename(uploadParent).toLowerCase() === "app" &&
    existsSync(bundleData)
  ) {
    return path.join(bundleData, LAN_DIR_NAME);
  }
  return path.join(uploadParent, LAN_DIR_NAME);
}

function materialPaths(mode: "cloud" | "manual", env = envOrDefault()) {
  const dir = lanHttpsDir(env);
  return mode === "cloud"
    ? {
        certPath: path.join(dir, CLOUD_CERT),
        dir,
        keyPath: path.join(dir, CLOUD_KEY),
      }
    : {
        certPath: path.join(dir, MANUAL_CERT),
        dir,
        keyPath: path.join(dir, MANUAL_KEY),
      };
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function writePrivateFile(
  filePath: string,
  content: string
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { mode: 0o700, recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, content, { mode: 0o600 });
  await fs.chmod(tmp, 0o600).catch(() => undefined);
  await fs.rename(tmp, filePath);
  await fs.chmod(filePath, 0o600).catch(() => undefined);
}

export function isPrivateLanIpv4(value: string): boolean {
  const octets = ipv4Octets(value);
  if (!octets) {
    return false;
  }
  const [a, b] = octets;
  return (
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}

/** IPv4 que a Cloud deve publicar: override explícito, APP_URL/API_URL
 * privados, ou o primeiro adaptador real. Nunca usa CGNAT/loopback/público. */
export function resolveLanHttpsAdvertiseIp(
  env = envOrDefault()
): string | null {
  const explicit = env.LAN_HTTPS_ADVERTISE_IP?.trim();
  if (explicit && isPrivateLanIpv4(explicit)) {
    return explicit;
  }
  for (const raw of [env.APP_URL, env.API_URL]) {
    if (!raw) {
      continue;
    }
    try {
      const host = new URL(raw).hostname;
      if (isPrivateLanIpv4(host)) {
        return host;
      }
    } catch {
      // URL inválida não pode decidir o IP anunciado.
    }
  }
  return lanIpv4Addresses().find(isPrivateLanIpv4) ?? null;
}

/** Gera ou relê a chave Cloud local. Nunca a envia, regista ou devolve em API. */
export async function ensureCloudLanKey(env = envOrDefault()): Promise<string> {
  const { keyPath } = materialPaths("cloud", env);
  try {
    const existing = await fs.readFile(keyPath, "utf8");
    createPrivateKey(existing);
    return existing;
  } catch {
    // Gera abaixo — ausência ou corrupção da chave nunca é fatal porque a
    // emissão pode produzir um certificado novo para a mesma identidade DNS.
  }
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyPem = pair.privateKey
    .export({ format: "pem", type: "pkcs8" })
    .toString();
  await writePrivateFile(keyPath, keyPem);
  return keyPem;
}

async function webCryptoPairFromPkcs8(keyPem: string): Promise<CryptoKeyPair> {
  const keyObject = createPrivateKey(keyPem);
  const privateDer = keyObject.export({ format: "der", type: "pkcs8" });
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    privateDer,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const publicJwk = createPublicKey(keyObject).export({ format: "jwk" });
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    publicJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"]
  );
  return { privateKey, publicKey };
}

export async function createLanCsr(
  keyPem: string,
  hostname: string
): Promise<string> {
  const keys = await webCryptoPairFromPkcs8(keyPem);
  const csr = await Pkcs10CertificateRequestGenerator.create({
    extensions: [
      new SubjectAlternativeNameExtension([{ type: "dns", value: hostname }]),
    ],
    keys,
    name: `CN=${hostname}`,
    signingAlgorithm: { hash: { name: "SHA-256" }, name: "ECDSA" },
  });
  return csr.toString("pem");
}

export function firstCertificatePem(chainPem: string): string {
  const match = FIRST_CERTIFICATE_RE.exec(chainPem);
  if (!match) {
    throw new AppError("LAN_HTTPS_INVALID_CERTIFICATE");
  }
  return match[0];
}

function parseLeafCertificate(chainPem: string): X509Certificate {
  // ACME devolve a cadeia completa; o TLS precisa dela inteira, mas a
  // validação/expiração relevante é sempre o leaf (primeiro PEM).
  return new X509Certificate(firstCertificatePem(chainPem));
}

function publicKeyDerFromPrivate(keyPem: string): Buffer {
  return Buffer.from(
    createPublicKey(createPrivateKey(keyPem)).export({
      format: "der",
      type: "spki",
    })
  );
}

export function certificateMatchesKey(
  certPem: string,
  keyPem: string
): boolean {
  try {
    const cert = parseLeafCertificate(certPem);
    const certPublic = Buffer.from(
      cert.publicKey.export({ format: "der", type: "spki" })
    );
    return certPublic.equals(publicKeyDerFromPrivate(keyPem));
  } catch {
    return false;
  }
}

function cnFromSubject(subject: string): string | null {
  const match = CN_RE.exec(subject);
  return match?.[1]?.trim().toLowerCase() ?? null;
}

export function firstCertificateDnsName(cert: X509Certificate): string | null {
  const alt = cert.subjectAltName;
  if (alt) {
    const dnsNames = alt
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.startsWith("DNS:"))
      .map((part) => part.slice(4).trim().toLowerCase());
    const concrete = dnsNames.find((name) => !name.startsWith("*."));
    return concrete ?? dnsNames[0] ?? null;
  }
  return cnFromSubject(cert.subject);
}

function certificateCoversHostname(
  cert: X509Certificate,
  hostname: string
): boolean {
  try {
    const cn = cnFromSubject(cert.subject) ?? "";
    tls.checkServerIdentity(hostname, {
      subject: { CN: cn },
      subjectaltname: cert.subjectAltName,
    } as Parameters<typeof tls.checkServerIdentity>[1]);
    return true;
  } catch {
    return false;
  }
}

export function validateManualCertificateBundle(input: {
  certificatePem: string;
  hostname?: string;
  keyPem: string;
}): { expiresAt: Date; hostname: string } {
  const certificatePem = input.certificatePem.trim();
  const keyPem = input.keyPem.trim();
  if (
    !(
      certificatePem.includes("BEGIN CERTIFICATE") &&
      keyPem.includes("PRIVATE KEY")
    )
  ) {
    throw new AppError("LAN_HTTPS_INVALID_CERTIFICATE");
  }
  let cert: X509Certificate;
  try {
    cert = parseLeafCertificate(certificatePem);
    createPrivateKey(keyPem);
  } catch {
    throw new AppError("LAN_HTTPS_INVALID_CERTIFICATE");
  }
  if (!certificateMatchesKey(certificatePem, keyPem)) {
    throw new AppError("LAN_HTTPS_KEY_MISMATCH");
  }
  const now = Date.now();
  if (cert.validFromDate.getTime() > now || cert.validToDate.getTime() <= now) {
    throw new AppError("LAN_HTTPS_CERTIFICATE_EXPIRED");
  }
  const hostname = (
    input.hostname?.trim() ||
    firstCertificateDnsName(cert) ||
    ""
  ).toLowerCase();
  const validHostname =
    hostname.length <= 253 &&
    hostname.split(".").every((label) => DNS_LABEL_RE.test(label));
  if (!validHostname || hostname.startsWith("*.")) {
    throw new AppError("LAN_HTTPS_HOSTNAME_REQUIRED");
  }
  if (!certificateCoversHostname(cert, hostname)) {
    throw new AppError("LAN_HTTPS_HOSTNAME_MISMATCH");
  }
  return { expiresAt: cert.validToDate, hostname };
}

function effectiveMode(
  row: ShopSettingsRow | null
): "cloud" | "manual" | "off" {
  if (isModuleEnabled(row, "lan-https")) {
    return "cloud";
  }
  // Sem o módulo, material cloud antigo deixa de ser usado: a Cloud removeu
  // o registo A e o nome deixa de resolver. Um certificado manual guardado
  // volta a ser o modo gratuito, como documentado.
  if (row?.lanHttpsMode === "manual" || row?.lanHttpsManualUpdatedAt) {
    return "manual";
  }
  return "off";
}

async function existingMaterialMode(
  row: ShopSettingsRow | null
): Promise<"cloud" | "manual" | null> {
  const mode = effectiveMode(row);
  if (mode === "off") {
    return null;
  }
  const env = envOrDefault();
  const p = materialPaths(mode, env);
  return (await pathExists(p.keyPath)) && (await pathExists(p.certPath))
    ? mode
    : null;
}

async function readMaterial(mode: "cloud" | "manual") {
  const p = materialPaths(mode);
  const [certificatePem, keyPem] = await Promise.all([
    fs.readFile(p.certPath, "utf8"),
    fs.readFile(p.keyPath, "utf8"),
  ]);
  return { certificatePem, keyPem };
}

/** Recarrega o certificado atual no listener depois do arranque. O HTTPS é
 * best-effort; qualquer falha deixa o HTTP intacto. */
export async function reapplyLanHttpsCertificate(
  prisma: PrismaClient,
  log?: FastifyBaseLogger
): Promise<boolean> {
  try {
    const row = await prisma.shopSettings.findUnique({
      where: { id: "default" },
    });
    const mode = await existingMaterialMode(row);
    if (!mode) {
      clearLanHttpsCertificate();
      return false;
    }
    const material = await readMaterial(mode);
    if (!certificateMatchesKey(material.certificatePem, material.keyPem)) {
      clearLanHttpsCertificate();
      return false;
    }
    const cert = parseLeafCertificate(material.certificatePem);
    if (cert.validToDate.getTime() <= Date.now()) {
      clearLanHttpsCertificate();
      return false;
    }
    const hostname = row?.lanHttpsHostname ?? firstCertificateDnsName(cert);
    if (!hostname) {
      clearLanHttpsCertificate();
      return false;
    }
    return updateLanHttpsCertificate({
      cert: material.certificatePem,
      expiresAt: cert.validToDate,
      key: material.keyPem,
    });
  } catch (err) {
    log?.warn({ err }, "lan-https certificate reload failed");
    clearLanHttpsCertificate();
    return false;
  }
}

async function updateDnsState(
  prisma: PrismaClient,
  input: { detail: string | null; status: "fail" | "ok" | "unknown" }
): Promise<void> {
  await prisma.shopSettings.update({
    data: {
      lanHttpsDnsCheckedAt: new Date(),
      lanHttpsDnsDetail: input.detail,
      lanHttpsDnsStatus: input.status,
    },
    where: { id: "default" },
  });
}

export async function verifyLanHttpsDns(
  hostname: string,
  expectedIp: string | null,
  lookup: typeof dns.lookup = dns.lookup
): Promise<{ detail: string | null; status: "fail" | "ok" }> {
  try {
    const result = await lookup(hostname, { family: 4 });
    const address = Array.isArray(result) ? result[0]?.address : result.address;
    if (!address) {
      return { detail: "NO_A_RECORD", status: "fail" };
    }
    if (expectedIp && address !== expectedIp) {
      return { detail: `MISMATCH:${address}`, status: "fail" };
    }
    if (!isPrivateLanIpv4(address)) {
      return { detail: `NOT_PRIVATE:${address}`, status: "fail" };
    }
    return { detail: address, status: "ok" };
  } catch (err) {
    return {
      detail: (err as NodeJS.ErrnoException).code ?? "DNS_LOOKUP_FAILED",
      status: "fail",
    };
  }
}

export async function getLanHttpsStatus(
  prisma: PrismaClient
): Promise<LanHttpsPublicStatus> {
  const env = envOrDefault();
  const row = await prisma.shopSettings.findUnique({
    where: { id: "default" },
  });
  const listener = lanHttpsListenerState();
  const mode = effectiveMode(row);
  const manual = materialPaths("manual", env);
  const manualConfigured =
    Boolean(row?.lanHttpsManualUpdatedAt) ||
    ((await pathExists(manual.keyPath)) && (await pathExists(manual.certPath)));
  const hostname = row?.lanHttpsHostname ?? null;
  return {
    certificateIssuedAt: row?.lanHttpsIssuedAt?.toISOString() ?? null,
    certificateValidUntil: row?.lanHttpsExpiresAt?.toISOString() ?? null,
    configuredMode: row?.lanHttpsMode ?? "off",
    dns: {
      checkedAt: row?.lanHttpsDnsCheckedAt?.toISOString() ?? null,
      detail: row?.lanHttpsDnsDetail ?? null,
      status: row?.lanHttpsDnsStatus ?? "unknown",
    },
    hostname,
    httpPort: env.PORT,
    ipAddress: row?.lanHttpsLastIp ?? resolveLanHttpsAdvertiseIp(env),
    lastError: row?.lanHttpsLastError ?? null,
    listener,
    manualConfigured,
    mode,
    moduleEnabled: isModuleEnabled(row, "lan-https"),
    port: env.HTTPS_PORT,
    renewAfter: row?.lanHttpsRenewAfter?.toISOString() ?? null,
    url: hostname ? `https://${hostname}:${env.HTTPS_PORT}` : null,
  };
}

async function saveError(
  prisma: PrismaClient,
  message: string | null,
  attempt = false
): Promise<void> {
  await prisma.shopSettings.update({
    data: {
      lanHttpsLastAttemptAt: attempt ? new Date() : undefined,
      lanHttpsLastError: message,
    },
    where: { id: "default" },
  });
}

async function maintainManual(prisma: PrismaClient): Promise<void> {
  const row = await prisma.shopSettings.findUnique({
    where: { id: "default" },
  });
  // Um ciclo Pro pode ter usado as colunas públicas para o certificado ACME.
  // Quando o módulo é perdido, o modo gratuito volta ao material manual —
  // por isso os metadados são reconstruídos do PEM manual real, nunca da chave.
  let hostname = row?.lanHttpsHostname;
  try {
    const material = await readMaterial("manual");
    if (certificateMatchesKey(material.certificatePem, material.keyPem)) {
      const cert = parseLeafCertificate(material.certificatePem);
      hostname = firstCertificateDnsName(cert) ?? hostname;
      if (hostname) {
        await prisma.shopSettings.update({
          data: {
            lanHttpsCertificatePem: material.certificatePem,
            lanHttpsExpiresAt: cert.validToDate,
            lanHttpsHostname: hostname,
            lanHttpsMode: "manual",
            lanHttpsRenewAfter: new Date(
              cert.validToDate.getTime() - RENEW_BEFORE_MS
            ),
          },
          where: { id: "default" },
        });
      }
    }
  } catch {
    // Sem material válido o reapply abaixo limpa o listener; o HTTP continua.
  }
  if (!hostname) {
    return;
  }
  const ip = resolveLanHttpsAdvertiseIp();
  const dnsResult = await verifyLanHttpsDns(hostname, ip);
  await updateDnsState(prisma, dnsResult);
  await reapplyLanHttpsCertificate(prisma);
}

function cloudCredentials(
  row: ShopSettingsRow | null
): { apiUrl: string; token: string } | null {
  if (!(row?.cloudApiUrl && row.cloudShopTokenEncrypted)) {
    return null;
  }
  return {
    apiUrl: row.cloudApiUrl,
    token: decryptSecret(row.cloudShopTokenEncrypted),
  };
}

async function saveCloudCertificate(
  prisma: PrismaClient,
  input: {
    certificatePem: string;
    expiresAt: Date;
    hostname: string;
    ipAddress: string | null;
  }
): Promise<void> {
  await writePrivateFile(materialPaths("cloud").certPath, input.certificatePem);
  const keyPem = await ensureCloudLanKey();
  updateLanHttpsCertificate({
    cert: input.certificatePem,
    expiresAt: input.expiresAt,
    key: keyPem,
  });
  const renewAfter = new Date(input.expiresAt.getTime() - RENEW_BEFORE_MS);
  await prisma.shopSettings.update({
    data: {
      lanHttpsCertificatePem: input.certificatePem,
      lanHttpsExpiresAt: input.expiresAt,
      lanHttpsHostname: input.hostname,
      lanHttpsIssuedAt: new Date(),
      lanHttpsLastError: null,
      lanHttpsLastIp: input.ipAddress,
      lanHttpsMode: "cloud",
      lanHttpsRenewAfter: renewAfter,
    },
    where: { id: "default" },
  });
}

interface LanCloudCredentials {
  apiUrl: string;
  token: string;
}
interface LanCloudStatus {
  available?: boolean;
  hostname?: string;
  ipAddress?: string | null;
}

function cloudFailureMessage(
  response: { body: unknown } | null,
  fallback: string
): string {
  return response
    ? (errorMessage(response.body) ?? fallback)
    : "CLOUD_UNREACHABLE";
}

async function fetchCloudLanStatus(
  credentials: LanCloudCredentials
): Promise<{ error: string } | { hostname: string; ipAddress: string | null }> {
  const statusRes = await cloudFetch(credentials.apiUrl, "/shops/lan-https", {
    token: credentials.token,
  }).catch(() => null);
  if (!statusRes?.ok) {
    return { error: cloudFailureMessage(statusRes, "LAN_HTTPS_CLOUD_FAILED") };
  }
  const cloudStatus = statusRes.body as LanCloudStatus;
  if (!(cloudStatus.available && cloudStatus.hostname)) {
    return { error: "LAN_HTTPS_UNAVAILABLE" };
  }
  return {
    hostname: cloudStatus.hostname,
    ipAddress: cloudStatus.ipAddress ?? null,
  };
}

async function syncCloudLanDns(
  credentials: LanCloudCredentials,
  cloudStatus: { ipAddress: string | null },
  ip: string
): Promise<string | null> {
  if (cloudStatus.ipAddress === ip) {
    return null;
  }
  const dnsRes = await cloudFetch(credentials.apiUrl, "/shops/lan-https/dns", {
    body: { ipAddress: ip },
    method: "PUT",
    token: credentials.token,
  }).catch(() => null);
  if (!dnsRes?.ok) {
    return cloudFailureMessage(dnsRes, "LAN_HTTPS_DNS_FAILED");
  }
  return null;
}

export function lanHttpsCertificateShouldIssue(
  row: ShopSettingsRow | null,
  now = Date.now()
): boolean {
  if (row?.lanHttpsMode !== "cloud" || !row.lanHttpsCertificatePem) {
    return true;
  }
  const expiresAt = row.lanHttpsExpiresAt?.getTime() ?? 0;
  return expiresAt - RENEW_BEFORE_MS <= now;
}

function lanHttpsMayRetryIssuance(
  row: ShopSettingsRow | null,
  now = Date.now()
): boolean {
  const lastAttempt = row?.lanHttpsLastAttemptAt?.getTime() ?? 0;
  return now - lastAttempt >= RETRY_ISSUANCE_MS;
}

async function issueCloudLanCertificate(
  prisma: PrismaClient,
  credentials: LanCloudCredentials,
  hostname: string,
  ip: string
): Promise<string | null> {
  await saveError(prisma, null, true);
  try {
    const keyPem = await ensureCloudLanKey();
    const csr = await createLanCsr(keyPem, hostname);
    const issueRes = await cloudFetch(
      credentials.apiUrl,
      "/shops/lan-https/certificate",
      {
        body: { csr },
        method: "POST",
        timeoutMs: 60_000,
        token: credentials.token,
      }
    ).catch(() => null);
    if (!issueRes?.ok) {
      return cloudFailureMessage(issueRes, "LAN_HTTPS_ISSUANCE_FAILED");
    }
    const issued = issueRes.body as {
      certificate?: string;
      expiresAt?: string;
      hostname?: string;
    };
    if (!(issued.certificate && issued.expiresAt)) {
      return "LAN_HTTPS_ISSUANCE_FAILED";
    }
    if (!certificateMatchesKey(issued.certificate, keyPem)) {
      return "LAN_HTTPS_KEY_MISMATCH";
    }
    const issuedCert = parseLeafCertificate(issued.certificate);
    const returnedHostname = issued.hostname ?? hostname;
    if (
      returnedHostname !== hostname ||
      !certificateCoversHostname(issuedCert, hostname) ||
      issuedCert.validToDate.getTime() <= Date.now()
    ) {
      return "LAN_HTTPS_INVALID_CERTIFICATE";
    }
    await saveCloudCertificate(prisma, {
      certificatePem: issued.certificate,
      expiresAt: new Date(issued.expiresAt),
      hostname: issued.hostname ?? hostname,
      ipAddress: ip,
    });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "LAN_HTTPS_ISSUANCE_FAILED";
  }
}

async function maintainCloud(
  prisma: PrismaClient,
  log?: FastifyBaseLogger
): Promise<void> {
  const row = await prisma.shopSettings.findUnique({
    where: { id: "default" },
  });
  const credentials = cloudCredentials(row);
  if (!credentials) {
    return;
  }

  const cloudStatus = await fetchCloudLanStatus(credentials);
  if ("error" in cloudStatus) {
    await saveError(prisma, cloudStatus.error);
    return;
  }
  const ip = resolveLanHttpsAdvertiseIp();
  if (!ip) {
    await saveError(prisma, "LAN_HTTPS_NO_PRIVATE_IP");
    return;
  }
  const dnsError = await syncCloudLanDns(credentials, cloudStatus, ip);
  if (dnsError) {
    await saveError(prisma, dnsError);
    return;
  }

  if (lanHttpsCertificateShouldIssue(row) && lanHttpsMayRetryIssuance(row)) {
    const issueError = await issueCloudLanCertificate(
      prisma,
      credentials,
      cloudStatus.hostname,
      ip
    );
    if (issueError) {
      log?.warn({ err: issueError }, "lan-https issuance/renewal failed");
      await saveError(prisma, issueError);
    }
  } else {
    await prisma.shopSettings.update({
      data: { lanHttpsLastIp: ip },
      where: { id: "default" },
    });
    await reapplyLanHttpsCertificate(prisma);
  }

  const dnsResult = await verifyLanHttpsDns(cloudStatus.hostname, ip);
  await updateDnsState(prisma, dnsResult);
}

let maintaining = false;

/** Manutenção idempotente: atualiza IP/DNS, emite/renova no modo Pro e
 * verifica a resolução local no modo manual. Chamado no arranque e por timer. */
export async function maintainLanHttps(
  prisma: PrismaClient,
  log?: FastifyBaseLogger
): Promise<void> {
  if (maintaining) {
    return;
  }
  maintaining = true;
  try {
    const row = await prisma.shopSettings.findUnique({
      where: { id: "default" },
    });
    const mode = effectiveMode(row);
    if (mode === "cloud") {
      await maintainCloud(prisma, log);
    } else if (mode === "manual") {
      await maintainManual(prisma);
    } else {
      await reapplyLanHttpsCertificate(prisma, log);
    }
  } catch (err) {
    log?.warn({ err }, "lan-https maintenance failed");
  } finally {
    maintaining = false;
  }
}

export async function installManualLanHttpsCertificate(
  prisma: PrismaClient,
  input: { certificatePem: string; hostname?: string; keyPem: string }
): Promise<LanHttpsPublicStatus> {
  const row = await prisma.shopSettings.findUnique({
    where: { id: "default" },
  });
  if (isModuleEnabled(row, "lan-https")) {
    throw new AppError("LAN_HTTPS_PRO_ACTIVE");
  }
  const validated = validateManualCertificateBundle(input);
  const paths = materialPaths("manual");
  await writePrivateFile(paths.keyPath, input.keyPem.trim());
  await writePrivateFile(paths.certPath, input.certificatePem.trim());
  const renewAfter = new Date(validated.expiresAt.getTime() - RENEW_BEFORE_MS);
  await prisma.shopSettings.update({
    data: {
      lanHttpsCertificatePem: input.certificatePem.trim(),
      lanHttpsDnsDetail: null,
      lanHttpsDnsStatus: "unknown",
      lanHttpsExpiresAt: validated.expiresAt,
      lanHttpsHostname: validated.hostname,
      lanHttpsIssuedAt: new Date(),
      lanHttpsLastError: null,
      lanHttpsManualUpdatedAt: new Date(),
      lanHttpsMode: "manual",
      lanHttpsRenewAfter: renewAfter,
    },
    where: { id: "default" },
  });
  updateLanHttpsCertificate({
    cert: input.certificatePem.trim(),
    expiresAt: validated.expiresAt,
    key: input.keyPem.trim(),
  });
  await maintainLanHttps(prisma);
  return getLanHttpsStatus(prisma);
}

export async function removeManualLanHttpsCertificate(
  prisma: PrismaClient
): Promise<LanHttpsPublicStatus> {
  const paths = materialPaths("manual");
  await Promise.all([
    fs.unlink(paths.keyPath).catch(() => undefined),
    fs.unlink(paths.certPath).catch(() => undefined),
  ]);
  await prisma.shopSettings.update({
    data: {
      lanHttpsCertificatePem: null,
      lanHttpsDnsDetail: null,
      lanHttpsDnsStatus: "unknown",
      lanHttpsExpiresAt: null,
      lanHttpsHostname: null,
      lanHttpsIssuedAt: null,
      lanHttpsLastError: null,
      lanHttpsManualUpdatedAt: null,
      lanHttpsMode: "off",
      lanHttpsRenewAfter: null,
    },
    where: { id: "default" },
  });
  clearLanHttpsCertificate();
  return getLanHttpsStatus(prisma);
}
