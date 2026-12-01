import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { PrismaClient } from "@generated/client";
import { AppError, isAppError } from "@shared/errors/app-error.js";
import { loadEnv } from "../config/env.js";
import { decryptBuffer, encryptBuffer } from "../lib/crypto.js";

const KINDS = new Set(["ID_DOCUMENT", "ORIGINAL_INVOICE"]);
export const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

function hasBytes(buffer: Buffer, offset: number, bytes: number[]): boolean {
  return bytes.every((byte, index) => buffer[offset + index] === byte);
}

export function documentBufferMatchesMime(
  buffer: Buffer,
  mimeType: string
): boolean {
  switch (mimeType.toLowerCase()) {
    case "application/pdf":
      return hasBytes(buffer, 0, [0x25, 0x50, 0x44, 0x46, 0x2d]);
    case "image/jpeg":
      return hasBytes(buffer, 0, [0xff, 0xd8, 0xff]);
    case "image/png":
      return hasBytes(
        buffer,
        0,
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
      );
    case "image/webp":
      return (
        buffer.length >= 12 &&
        hasBytes(buffer, 0, [0x52, 0x49, 0x46, 0x46]) &&
        hasBytes(buffer, 8, [0x57, 0x45, 0x42, 0x50])
      );
    default:
      return false;
  }
}

function documentsDir(): string {
  return path.join(path.resolve(loadEnv().UPLOAD_DIR), "trade-in-documents");
}

function publicMeta<T extends { encryptedPath?: string }>(row: T) {
  const { encryptedPath: _encryptedPath, ...rest } = row;
  return rest;
}

export async function saveTradeInDocument(
  prisma: PrismaClient,
  tradeInId: string,
  input: {
    buffer: Buffer;
    fileName: string;
    kind: string;
    mimeType: string;
  },
  userId: string
) {
  if (!KINDS.has(input.kind)) {
    throw new AppError("VALIDATION_ERROR");
  }
  const mimeType = input.mimeType.toLowerCase();
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new AppError("INVALID_FILE_TYPE");
  }
  if (input.buffer.length === 0) {
    throw new AppError("NO_FILE_UPLOADED");
  }
  if (input.buffer.length > MAX_DOCUMENT_BYTES) {
    throw new AppError("FILE_TOO_LARGE");
  }
  if (!documentBufferMatchesMime(input.buffer, mimeType)) {
    throw new AppError("INVALID_FILE_TYPE");
  }
  const tradeIn = await prisma.tradeIn.findUnique({
    select: { id: true },
    where: { id: tradeInId },
  });
  if (!tradeIn) {
    throw new AppError("TRADE_IN_NOT_FOUND");
  }

  const id = randomUUID();
  const encryptedPath = path.join(documentsDir(), `${id}.bin`);
  await mkdir(documentsDir(), { recursive: true });
  await writeFile(encryptedPath, encryptBuffer(input.buffer), { mode: 0o600 });
  try {
    const row = await prisma.tradeInDocumentAttachment.create({
      data: {
        createdById: userId,
        encryptedPath,
        fileName: input.fileName.slice(0, 180) || "documento",
        id,
        kind: input.kind as never,
        mimeType: mimeType.slice(0, 120) || "application/octet-stream",
        sizeBytes: input.buffer.length,
        tradeInId,
      },
    });
    return publicMeta(row);
  } catch (err) {
    await rm(encryptedPath, { force: true });
    throw err;
  }
}

export async function listTradeInDocuments(
  prisma: PrismaClient,
  tradeInId: string
) {
  const rows = await prisma.tradeInDocumentAttachment.findMany({
    orderBy: { createdAt: "asc" },
    where: { deletedAt: null, tradeInId },
  });
  return rows.map(publicMeta);
}

export async function readTradeInDocument(
  prisma: PrismaClient,
  attachmentId: string,
  userId: string,
  tradeInId?: string
) {
  const row = await prisma.tradeInDocumentAttachment.findUnique({
    where: { id: attachmentId },
  });
  if (!row || row.deletedAt || (tradeInId && row.tradeInId !== tradeInId)) {
    throw new AppError("TRADE_IN_DOCUMENT_NOT_FOUND");
  }
  const encrypted = await readFile(row.encryptedPath).catch(() => null);
  if (!encrypted) {
    throw new AppError("TRADE_IN_DOCUMENT_NOT_FOUND");
  }
  let buffer: Buffer;
  try {
    buffer = decryptBuffer(encrypted);
  } catch (error) {
    if (isAppError(error) && error.code === "ENCRYPTED_PAYLOAD_INVALID") {
      await prisma.tradeInDocumentAccessLog.create({
        data: { action: "VIEW_FAILED", attachmentId, userId },
      });
      throw new AppError("TRADE_IN_DOCUMENT_UNREADABLE");
    }
    throw error;
  }
  await prisma.tradeInDocumentAccessLog.create({
    data: { action: "VIEW", attachmentId, userId },
  });
  const safeInline = documentBufferMatchesMime(buffer, row.mimeType);
  return {
    buffer,
    fileName: row.fileName,
    mimeType: safeInline ? row.mimeType : "application/octet-stream",
    safeInline,
  };
}

export async function deleteTradeInDocument(
  prisma: PrismaClient,
  attachmentId: string,
  userId: string,
  tradeInId?: string
) {
  const row = await prisma.tradeInDocumentAttachment.findUnique({
    where: { id: attachmentId },
  });
  if (!row || row.deletedAt || (tradeInId && row.tradeInId !== tradeInId)) {
    throw new AppError("TRADE_IN_DOCUMENT_NOT_FOUND");
  }
  // O soft-delete commita antes de mexer no disco: uma conclusão de compra
  // que trancou esta linha com SELECT … FOR UPDATE não pode ficar sem a
  // prova enquanto a remoção do ficheiro espera pela transação. Se o rm
  // falhar depois do commit, a reconciliação diária trata o ficheiro como
  // órfão fora da janela de proteção.
  await prisma.$transaction(async (tx) => {
    await tx.tradeInDocumentAttachment.update({
      data: { deletedAt: new Date(), deletedById: userId },
      where: { id: attachmentId },
    });
    await tx.tradeInDocumentAccessLog.create({
      data: { action: "DELETE", attachmentId, userId },
    });
  });
  await rm(row.encryptedPath, { force: true }).catch(() => undefined);
  return { deleted: true };
}

/**
 * Purga opcional — só corre quando tradeInAutoPurgeYears está definido.
 * Devolve o número de ficheiros removidos; sem opção é sempre 0.
 */
export async function purgeExpiredTradeInDocuments(
  prisma: PrismaClient,
  now = new Date()
): Promise<number> {
  const settings = await prisma.shopSettings.findUnique({
    select: { tradeInAutoPurgeYears: true },
    where: { id: "default" },
  });
  const years = settings?.tradeInAutoPurgeYears;
  if (!years) {
    return 0;
  }
  const cutoff = new Date(now);
  cutoff.setFullYear(cutoff.getFullYear() - years);
  const rows = await prisma.tradeInDocumentAttachment.findMany({
    where: { createdAt: { lt: cutoff }, deletedAt: null },
  });
  let removed = 0;
  for (const row of rows) {
    try {
      // A mesma ordenação do apagamento manual: a linha fica inativa antes
      // de o ficheiro sair, fechando a corrida com a conclusão da compra.
      // Se a remoção física falhar, a reconciliação limpa o órfão depois.
      await prisma.tradeInDocumentAttachment.update({
        data: { deletedAt: now },
        where: { id: row.id },
      });
      await rm(row.encryptedPath, { force: true }).catch(() => undefined);
      removed += 1;
    } catch {
      // Se o update falhar o registo continua ativo e volta a ser tentado
      // na próxima purga — nunca fica só escondido da aplicação.
    }
  }
  return removed;
}

const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

interface ReconciliationRow {
  deletedAt: Date | null;
  encryptedPath: string;
  id: string;
}

async function statIfExists(filePath: string): Promise<Stats | null> {
  try {
    return await stat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function isMissingActiveFile(
  prisma: PrismaClient,
  row: ReconciliationRow
): Promise<boolean> {
  const fileStat = await statIfExists(
    path.join(documentsDir(), `${row.id}.bin`)
  );
  if (fileStat) {
    return false;
  }
  // Uma purga/apagamento concorrente marca primeiro a linha como apagada
  // e só depois remove o ficheiro. A verificação fresca depois do stat
  // evita um falso aviso de investigação para uma remoção intencional.
  const fresh = await prisma.tradeInDocumentAttachment.findUnique({
    select: { deletedAt: true },
    where: { id: row.id },
  });
  return Boolean(fresh && !fresh.deletedAt);
}

/**
 * Reconciliação diária dos anexos cifrados:
 * - ficheiro sem registo ativo há mais de 24 h → apagado do disco (resto de
 *   um upload interrompido entre a escrita e o INSERT dos metadados; a
 *   janela de 24 h protege um upload ainda em curso);
 * - registo ativo cujo ficheiro já não existe → aviso no log (o apagamento
 *   foi externo à aplicação; o registo fica para investigação, não se apaga
 *   em silêncio).
 */

async function findOrphanCandidates(
  binEntries: string[],
  rowsById: Map<string, ReconciliationRow>,
  now: Date
): Promise<string[]> {
  const candidates: string[] = [];
  for (const entry of binEntries) {
    const attachmentId = entry.slice(0, -".bin".length);
    const row = rowsById.get(attachmentId);
    if (row && !row.deletedAt) {
      continue;
    }
    const filePath = path.join(documentsDir(), entry);
    const fileStat = await statIfExists(filePath);
    if (!fileStat || now.getTime() - fileStat.mtimeMs < ORPHAN_GRACE_MS) {
      continue;
    }
    candidates.push(filePath);
  }
  return candidates;
}

export async function reconcileTradeInDocuments(
  prisma: PrismaClient,
  log: {
    error: (obj: object, msg: string) => void;
    warn: (obj: object, msg: string) => void;
  },
  now = new Date()
): Promise<{ missingFiles: number; orphansRemoved: number }> {
  const rows = await prisma.tradeInDocumentAttachment.findMany({
    select: {
      deletedAt: true,
      encryptedPath: true,
      fileName: true,
      id: true,
      tradeInId: true,
    },
  });
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  const activeRows = rows.filter((row) => !row.deletedAt);

  let entries: string[] = [];
  try {
    entries = await readdir(documentsDir());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // Diretoria ainda não existe — nunca houve uploads, nada a reconciliar.
      entries = [];
    } else {
      throw error;
    }
  }
  const binEntries = entries.filter((entry) => entry.endsWith(".bin"));
  const fileIds = new Set(
    binEntries.map((entry) => entry.slice(0, -".bin".length))
  );
  const activeFilesFound = activeRows.filter((row) => fileIds.has(row.id));

  const candidates = await findOrphanCandidates(binEntries, rowsById, now);

  const deletesExceedSafetyShare =
    binEntries.length > 0 && candidates.length / binEntries.length > 0.2;
  const noActiveFileFound =
    activeRows.length > 0 && activeFilesFound.length === 0;
  if (deletesExceedSafetyShare || noActiveFileFound) {
    log.error(
      {
        activeAttachments: activeRows.length,
        activeFilesFound: activeFilesFound.length,
        binFiles: binEntries.length,
        orphanCandidates: candidates.length,
      },
      "trade-in document reconciliation safety brake — no files removed"
    );
  }
  let orphansRemoved = 0;
  if (!(deletesExceedSafetyShare || noActiveFileFound)) {
    for (const filePath of candidates) {
      await rm(filePath, { force: true });
      orphansRemoved += 1;
    }
  }

  let missingFiles = 0;
  for (const row of activeRows) {
    if (!(await isMissingActiveFile(prisma, row))) {
      continue;
    }
    missingFiles += 1;
    log.warn(
      {
        attachmentId: row.id,
        fileName: row.fileName,
        tradeInId: row.tradeInId,
      },
      "trade-in document attachment record without file on disk — investigate"
    );
  }

  return { missingFiles, orphansRemoved };
}
