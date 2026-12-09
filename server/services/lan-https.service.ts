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
import { loadEnv, resolveLanHttpsPublicPort } from "../config/env.js";
import { decryptSecret } from "../lib/crypto.js";
import { lanIpv4Addresses } from "../lib/mdns.js";
import { isModuleEnabled } from "../utils/modules.js";
import { cloudFetch, errorMessage } from "./cloud.service.js";
import {
  ensureLanHttpsListener,
  lanHttpsListenerMaterialMode,
  lanHttpsListenerState,
  stopLanHttpsListener,
  updateLanHttpsCertificate,
} from "./lan-https-listener.js";
import { hardenWindowsLanHttpsDirectory } from "./windows-lan-security.js";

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
const PEM_BLOCK_RE = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]+?-----END \1-----/g;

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
  port: number | null;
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

async function manualRecoveryBackupPaths(paths: {
  certPath: string;
  dir: string;
  keyPath: string;
}): Promise<string[]> {
  const prefixes = [
    path.basename(paths.keyPath),
    path.basename(paths.certPath),
  ];
  try {
    return (await fs.readdir(paths.dir))
      .filter(
        (name) =>
          name.endsWith(".backup") &&
          prefixes.some((prefix) => name.startsWith(`${prefix}.`))
      )
      .map((name) => path.join(paths.dir, name));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function writePrivateStage(
  filePath: string,
  content: string
): Promise<string> {
  await fs.mkdir(path.dirname(filePath), { mode: 0o700, recursive: true });
  // Em Windows o modo POSIX não toca na DACL herdada. Falhar aqui é melhor
  // do que escrever uma chave privada legível por outros utilizadores locais.
  await hardenWindowsLanHttpsDirectory(path.dirname(filePath));
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, content, { mode: 0o600 });
  await fs.chmod(tmp, 0o600).catch(() => undefined);
  return tmp;
}

async function writePrivateFile(
  filePath: string,
  content: string
): Promise<void> {
  const tmp = await writePrivateStage(filePath, content);
  await fs.rename(tmp, filePath);
  await fs.chmod(filePath, 0o600).catch(() => undefined);
}

interface PrivateFileBackup {
  backupPath: string | null;
  targetPath: string;
}

async function backupPrivateFile(
  targetPath: string
): Promise<PrivateFileBackup> {
  const backupPath = `${targetPath}.${randomUUID()}.backup`;
  try {
    await fs.copyFile(targetPath, backupPath);
    await fs.chmod(backupPath, 0o600).catch(() => undefined);
    return { backupPath, targetPath };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { backupPath: null, targetPath };
    }
    // Sem backup confirmado não há comuta segura: uma falha a meio podia
    // apagar a chave anterior em vez de a restaurar.
    throw err;
  }
}

async function restorePrivateFile(backup: PrivateFileBackup): Promise<void> {
  if (backup.backupPath) {
    await fs.copyFile(backup.backupPath, backup.targetPath);
    await fs.chmod(backup.targetPath, 0o600).catch(() => undefined);
  } else {
    await fs.unlink(backup.targetPath).catch(() => undefined);
  }
}

async function renamePrivateStage(
  stagePath: string,
  targetPath: string
): Promise<void> {
  try {
    await fs.rename(stagePath, targetPath);
  } catch (err) {
    // Windows pode recusar rename por cima de um ficheiro existente. O backup
    // já existe neste ponto, por isso o destino pode ser retirado e reposto.
    await fs.unlink(targetPath).catch(() => undefined);
    try {
      await fs.rename(stagePath, targetPath);
    } catch {
      throw err;
    }
  }
  await fs.chmod(targetPath, 0o600).catch(() => undefined);
}

/** Escreve o par manual em staging e só depois o comuta. Se a comuta falhar,
 * o par anterior é reposto — nunca fica uma chave nova com certificado velho. */
async function replaceManualMaterialPair(input: {
  certificatePem: string;
  keyPem: string;
}): Promise<void> {
  const paths = materialPaths("manual");
  const keyStage = await writePrivateStage(paths.keyPath, input.keyPem);
  let certStage: string | null = null;
  try {
    certStage = await writePrivateStage(paths.certPath, input.certificatePem);
  } catch (err) {
    await fs.unlink(keyStage).catch(() => undefined);
    throw err;
  }
  const backups: PrivateFileBackup[] = [];
  try {
    backups.push(await backupPrivateFile(paths.keyPath));
    backups.push(await backupPrivateFile(paths.certPath));
  } catch (err) {
    // Ainda nada foi comutado: remove staging e qualquer backup parcial para
    // não deixar cópias extra da chave quando a instalação é abortada.
    await Promise.all([
      fs.unlink(keyStage).catch(() => undefined),
      fs.unlink(certStage).catch(() => undefined),
      ...backups.flatMap((backup) =>
        backup.backupPath
          ? [fs.unlink(backup.backupPath).catch(() => undefined)]
          : []
      ),
    ]);
    throw err;
  }
  const restoredBackups = new Set<PrivateFileBackup>();
  let rollbackNeeded = false;
  try {
    await renamePrivateStage(keyStage, paths.keyPath);
    await renamePrivateStage(certStage, paths.certPath);
  } catch (err) {
    rollbackNeeded = true;
    await Promise.all(
      backups.map(async (backup) => {
        try {
          await restorePrivateFile(backup);
          restoredBackups.add(backup);
        } catch {
          // Mantém o .backup: pode ser a única cópia recuperável da chave.
        }
      })
    );
    throw err;
  } finally {
    await Promise.all([
      fs.unlink(keyStage).catch(() => undefined),
      fs.unlink(certStage).catch(() => undefined),
      ...backups.flatMap((backup) =>
        backup.backupPath && (!rollbackNeeded || restoredBackups.has(backup))
          ? [fs.unlink(backup.backupPath).catch(() => undefined)]
          : []
      ),
    ]);
  }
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

/** PEM de certificado exatamente como deve ser persistido: um ou mais blocos
 * CERTIFICATE (cadeia permitida), sem chaves/private keys/comentários nem
 * outro material PEM colado pelo operador. */
export function normalizeCertificateChainPem(input: string): string {
  const blocks: string[] = [];
  for (const match of input.matchAll(PEM_BLOCK_RE)) {
    if (match[1] !== "CERTIFICATE") {
      throw new AppError("LAN_HTTPS_INVALID_CERTIFICATE");
    }
    blocks.push(match[0]);
  }
  const remainder = input.replace(PEM_BLOCK_RE, "").trim();
  if (blocks.length === 0 || remainder) {
    throw new AppError("LAN_HTTPS_INVALID_CERTIFICATE");
  }
  return `${blocks.join("\n")}\n`;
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
    return dnsNames.find((name) => !name.startsWith("*.")) ?? null;
  }
  const cn = cnFromSubject(cert.subject);
  return cn?.startsWith("*.") ? null : cn;
}

function certificateCoversHostname(
  cert: X509Certificate,
  hostname: string
): boolean {
  try {
    const cn = cnFromSubject(cert.subject) ?? "";
    const mismatch = tls.checkServerIdentity(hostname, {
      subject: { CN: cn },
      subjectaltname: cert.subjectAltName,
    } as Parameters<typeof tls.checkServerIdentity>[1]);
    // Node/Bun devolvem Error para mismatch — só undefined significa match.
    return mismatch === undefined;
  } catch {
    return false;
  }
}

export function validateManualCertificateBundle(input: {
  certificatePem: string;
  hostname?: string;
  keyPem: string;
}): { certificatePem: string; expiresAt: Date; hostname: string } {
  const certificatePem = normalizeCertificateChainPem(input.certificatePem);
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
  return {
    certificatePem,
    expiresAt: cert.validToDate,
    hostname,
  };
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

async function materialPairExists(
  mode: "cloud" | "manual",
  env = envOrDefault()
): Promise<boolean> {
  const p = materialPaths(mode, env);
  return (await pathExists(p.keyPath)) && (await pathExists(p.certPath));
}

export async function existingMaterialMode(
  row: ShopSettingsRow | null
): Promise<"cloud" | "manual" | null> {
  const mode = effectiveMode(row);
  if (mode === "off") {
    return null;
  }
  if (await materialPairExists(mode)) {
    return mode;
  }
  // Na primeira ativação Pro ainda não existe material Cloud. Mantém-se o
  // manual anterior a servir até a primeira emissão ACME comutar o listener.
  if (mode === "cloud" && (await materialPairExists("manual"))) {
    return "manual";
  }
  return null;
}

async function readMaterial(mode: "cloud" | "manual") {
  const p = materialPaths(mode);
  const [certificatePem, keyPem] = await Promise.all([
    fs.readFile(p.certPath, "utf8"),
    fs.readFile(p.keyPath, "utf8"),
  ]);
  return { certificatePem, keyPem };
}

/** O backup da loja inclui a base de dados mas nunca a chave privada. Antes
 * de confiar na validade escrita na BD, o par local tem de existir, casar e
 * cobrir o hostname atual — caso contrário emite-se um certificado novo. */
async function cloudMaterialUsable(hostname: string): Promise<boolean> {
  try {
    const material = await readMaterial("cloud");
    if (!certificateMatchesKey(material.certificatePem, material.keyPem)) {
      return false;
    }
    const cert = parseLeafCertificate(material.certificatePem);
    return (
      cert.validToDate.getTime() > Date.now() &&
      certificateCoversHostname(cert, hostname)
    );
  } catch {
    return false;
  }
}

let lanHttpsLifecycleTail: Promise<void> = Promise.resolve();

/** Serializa instalação, remoção, emissão e reload do material TLS neste
 * processo. A comutação usa dois ficheiros; sem esta fila duas operações
 * podiam intercalar uma chave com o certificado de outra geração. */
async function withLanHttpsLifecycleLock<T>(
  operation: () => Promise<T>
): Promise<T> {
  const previous = lanHttpsLifecycleTail;
  let release!: () => void;
  lanHttpsLifecycleTail = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

async function applyLanHttpsCertificate(input: {
  cert: string;
  expiresAt?: Date | null;
  key: string;
  materialMode: "cloud" | "manual";
}): Promise<boolean> {
  // `LAN_HTTPS_PUBLIC_PORT=0` é uma contingência HTTP-only: não é só esconder
  // o URL — também impede o bind TLS mesmo que exista material válido em disco.
  if (resolveLanHttpsPublicPort() === null) {
    await stopLanHttpsListener();
    return false;
  }
  if (!(await ensureLanHttpsListener())) {
    // Um bind falhado também é HTTPS indisponível: remove qualquer regra
    // dinâmica deixada por uma execução anterior em vez de a manter aberta.
    await stopLanHttpsListener();
    return false;
  }
  const loaded = updateLanHttpsCertificate(input);
  if (!loaded) {
    await stopLanHttpsListener();
  }
  return loaded;
}

/** Recarrega o certificado atual no listener depois do arranque. O HTTPS é
 * best-effort; qualquer falha deixa o HTTP intacto. */
async function reapplyLanHttpsCertificateLocked(
  prisma: PrismaClient,
  log?: FastifyBaseLogger
): Promise<boolean> {
  try {
    const row = await prisma.shopSettings.findUnique({
      where: { id: "default" },
    });
    const mode = await existingMaterialMode(row);
    if (!mode) {
      await stopLanHttpsListener();
      return false;
    }
    const material = await readMaterial(mode);
    if (!certificateMatchesKey(material.certificatePem, material.keyPem)) {
      await stopLanHttpsListener();
      return false;
    }
    const cert = parseLeafCertificate(material.certificatePem);
    if (cert.validToDate.getTime() <= Date.now()) {
      await stopLanHttpsListener();
      return false;
    }
    const storedHostname =
      mode === "manual"
        ? (row?.lanHttpsManualHostname ?? row?.lanHttpsHostname)
        : row?.lanHttpsHostname;
    const hostname = storedHostname ?? firstCertificateDnsName(cert);
    if (!(hostname && certificateCoversHostname(cert, hostname))) {
      await stopLanHttpsListener();
      return false;
    }
    // Ao sair do Pro, as colunas públicas ainda podem descrever o certificado
    // Cloud. Reconcilia-as antes de servir o fallback: caso contrário o
    // hostname manual ficaria sem trusted origin até à manutenção agendada.
    if (mode === "manual" && effectiveMode(row) === "manual") {
      await prisma.shopSettings.update({
        data: {
          lanHttpsCertificatePem: material.certificatePem,
          lanHttpsExpiresAt: cert.validToDate,
          lanHttpsHostname: hostname,
          lanHttpsManualHostname: hostname,
          lanHttpsMode: "manual",
          lanHttpsRenewAfter: new Date(
            cert.validToDate.getTime() - RENEW_BEFORE_MS
          ),
        },
        where: { id: "default" },
      });
    }
    return await applyLanHttpsCertificate({
      cert: material.certificatePem,
      expiresAt: cert.validToDate,
      key: material.keyPem,
      materialMode: mode,
    });
  } catch (err) {
    log?.warn({ err }, "lan-https certificate reload failed");
    await stopLanHttpsListener();
    return false;
  }
}

export function reapplyLanHttpsCertificate(
  prisma: PrismaClient,
  log?: FastifyBaseLogger
): Promise<boolean> {
  return withLanHttpsLifecycleLock(() =>
    reapplyLanHttpsCertificateLocked(prisma, log)
  );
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
  const publicPort = resolveLanHttpsPublicPort(env);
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
    port: publicPort,
    renewAfter: row?.lanHttpsRenewAfter?.toISOString() ?? null,
    url: hostname && publicPort ? `https://${hostname}:${publicPort}` : null,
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
  let hostname = row?.lanHttpsManualHostname ?? row?.lanHttpsHostname;
  try {
    const material = await readMaterial("manual");
    if (certificateMatchesKey(material.certificatePem, material.keyPem)) {
      const cert = parseLeafCertificate(material.certificatePem);
      const keepStoredHostname =
        (row?.lanHttpsManualHostname || row?.lanHttpsMode === "manual") &&
        hostname &&
        certificateCoversHostname(cert, hostname);
      hostname = keepStoredHostname ? hostname : firstCertificateDnsName(cert);
      if (hostname) {
        await prisma.shopSettings.update({
          data: {
            lanHttpsCertificatePem: material.certificatePem,
            lanHttpsExpiresAt: cert.validToDate,
            lanHttpsHostname: hostname,
            lanHttpsManualHostname: hostname,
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
    await reapplyLanHttpsCertificateLocked(prisma);
    return;
  }
  const ip = resolveLanHttpsAdvertiseIp();
  const dnsResult = await verifyLanHttpsDns(hostname, ip);
  await updateDnsState(prisma, dnsResult);
  await reapplyLanHttpsCertificateLocked(prisma);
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
    keyPem: string;
  }
): Promise<void> {
  await writePrivateFile(materialPaths("cloud").certPath, input.certificatePem);
  await applyLanHttpsCertificate({
    cert: input.certificatePem,
    expiresAt: input.expiresAt,
    key: input.keyPem,
    materialMode: "cloud",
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
  now = Date.now(),
  hostname?: string
): boolean {
  if (row?.lanHttpsMode !== "cloud" || !row.lanHttpsCertificatePem) {
    return true;
  }
  if (hostname && row.lanHttpsHostname !== hostname) {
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
      keyPem,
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

  let shouldIssue = lanHttpsCertificateShouldIssue(
    row,
    Date.now(),
    cloudStatus.hostname
  );
  if (!(shouldIssue || (await cloudMaterialUsable(cloudStatus.hostname)))) {
    shouldIssue = true;
  }

  if (shouldIssue && lanHttpsMayRetryIssuance(row)) {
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
    await reapplyLanHttpsCertificateLocked(prisma);
  }

  const dnsResult = await verifyLanHttpsDns(cloudStatus.hostname, ip);
  await updateDnsState(prisma, dnsResult);
}

let maintaining = false;

async function maintainLanHttpsLocked(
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
      await reapplyLanHttpsCertificateLocked(prisma, log);
    }
  } catch (err) {
    log?.warn({ err }, "lan-https maintenance failed");
  } finally {
    maintaining = false;
  }
}

/** Manutenção idempotente: atualiza IP/DNS, emite/renova no modo Pro e
 * verifica a resolução local no modo manual. Chamado no arranque e por timer. */
export async function maintainLanHttps(
  prisma: PrismaClient,
  log?: FastifyBaseLogger
): Promise<void> {
  await withLanHttpsLifecycleLock(() => maintainLanHttpsLocked(prisma, log));
}

async function installManualLanHttpsCertificateLocked(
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
  await replaceManualMaterialPair({
    certificatePem: validated.certificatePem,
    keyPem: input.keyPem.trim(),
  });
  const renewAfter = new Date(validated.expiresAt.getTime() - RENEW_BEFORE_MS);
  await prisma.shopSettings.update({
    data: {
      lanHttpsCertificatePem: validated.certificatePem,
      lanHttpsDnsDetail: null,
      lanHttpsDnsStatus: "unknown",
      lanHttpsExpiresAt: validated.expiresAt,
      lanHttpsHostname: validated.hostname,
      lanHttpsIssuedAt: new Date(),
      lanHttpsLastError: null,
      lanHttpsManualHostname: validated.hostname,
      lanHttpsManualUpdatedAt: new Date(),
      lanHttpsMode: "manual",
      lanHttpsRenewAfter: renewAfter,
    },
    where: { id: "default" },
  });
  await applyLanHttpsCertificate({
    cert: validated.certificatePem,
    expiresAt: validated.expiresAt,
    key: input.keyPem.trim(),
    materialMode: "manual",
  });
  await maintainLanHttpsLocked(prisma);
  return getLanHttpsStatus(prisma);
}

export function installManualLanHttpsCertificate(
  prisma: PrismaClient,
  input: { certificatePem: string; hostname?: string; keyPem: string }
): Promise<LanHttpsPublicStatus> {
  return withLanHttpsLifecycleLock(() =>
    installManualLanHttpsCertificateLocked(prisma, input)
  );
}

async function removeManualLanHttpsCertificateLocked(
  prisma: PrismaClient
): Promise<LanHttpsPublicStatus> {
  const row = await prisma.shopSettings.findUnique({
    where: { id: "default" },
  });
  const proActive = isModuleEnabled(row, "lan-https");
  const paths = materialPaths("manual");
  const manualContextActive = lanHttpsListenerMaterialMode() === "manual";
  if (!proActive || manualContextActive) {
    // Retirar primeiro a identidade ao listener evita continuar a servir a
    // chave se uma falha posterior de I/O ou de BD impedir a remoção limpa.
    // Com Pro isto só acontece quando o contexto ativo ainda é o fallback manual.
    await stopLanHttpsListener();
  }
  if (proActive) {
    // Antes da primeira emissão Pro as colunas públicas ainda descrevem o
    // manual que está a ser apagado; nesse caso não podem continuar a anunciar
    // o endereço removido. Com um certificado Cloud já emitido preservam-se.
    const publicMaterialIsManual = row?.lanHttpsMode !== "cloud";
    await prisma.shopSettings.update({
      data: {
        ...(publicMaterialIsManual
          ? {
              lanHttpsCertificatePem: null,
              lanHttpsDnsDetail: null,
              lanHttpsDnsStatus: "unknown",
              lanHttpsExpiresAt: null,
              lanHttpsHostname: null,
              lanHttpsIssuedAt: null,
              lanHttpsRenewAfter: null,
            }
          : {}),
        lanHttpsManualHostname: null,
        lanHttpsManualUpdatedAt: null,
        lanHttpsMode: "cloud",
      },
      where: { id: "default" },
    });
  } else {
    // A identidade manual é retirada antes da melhor tentativa de apagar os
    // ficheiros. Se um unlink falhar, o erro impede reportar sucesso mas não
    // deixa a origem antiga autorizada nem o certificado a ser servido.
    await prisma.shopSettings.update({
      data: {
        lanHttpsCertificatePem: null,
        lanHttpsDnsDetail: null,
        lanHttpsDnsStatus: "unknown",
        lanHttpsExpiresAt: null,
        lanHttpsHostname: null,
        lanHttpsIssuedAt: null,
        lanHttpsLastError: null,
        lanHttpsManualHostname: null,
        lanHttpsManualUpdatedAt: null,
        lanHttpsMode: "off",
        lanHttpsRenewAfter: null,
      },
      where: { id: "default" },
    });
  }
  const recoveryBackups = await manualRecoveryBackupPaths(paths);
  const unlinkErrors = await Promise.all(
    [paths.keyPath, paths.certPath, ...recoveryBackups].map(
      async (filePath) => {
        try {
          await fs.unlink(filePath);
          return null;
        } catch (err) {
          return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : err;
        }
      }
    )
  );
  if (unlinkErrors.some(Boolean)) {
    throw new AppError("LAN_HTTPS_DELETE_FAILED");
  }
  return getLanHttpsStatus(prisma);
}

export function removeManualLanHttpsCertificate(
  prisma: PrismaClient
): Promise<LanHttpsPublicStatus> {
  return withLanHttpsLifecycleLock(() =>
    removeManualLanHttpsCertificateLocked(prisma)
  );
}
