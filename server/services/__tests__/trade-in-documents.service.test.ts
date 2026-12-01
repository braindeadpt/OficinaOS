import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvForTests } from "../../config/env.js";
import { encryptBuffer } from "../../lib/crypto.js";
import {
  deleteTradeInDocument,
  purgeExpiredTradeInDocuments,
  readTradeInDocument,
  reconcileTradeInDocuments,
  saveTradeInDocument,
} from "../trade-in-documents.service.js";

const writtenPaths: string[] = [];
const originalUploadDir = process.env.UPLOAD_DIR;
let testUploadDir: string | null = null;

beforeEach(async () => {
  // Nunca usar o UPLOAD_DIR real do developer: a reconciliação apaga
  // órfãos com mais de 24 h e estes testes criam ficheiros propositadamente
  // órfãos para validar essa rotina.
  testUploadDir = await mkdtemp(path.join(tmpdir(), "trade-in-docs-test-"));
  process.env.UPLOAD_DIR = testUploadDir;
  resetEnvForTests();
});

afterEach(async () => {
  await Promise.all(
    writtenPaths
      .splice(0)
      .map((p) => rm(p, { force: true }).catch(() => undefined))
  );
  if (originalUploadDir === undefined) {
    unsetEnv("UPLOAD_DIR");
  } else {
    process.env.UPLOAD_DIR = originalUploadDir;
  }
  resetEnvForTests();
  if (testUploadDir) {
    await rm(testUploadDir, { force: true, recursive: true });
    testUploadDir = null;
  }
});

function unsetEnv(key: string) {
  delete process.env[key];
}

function currentUploadDir() {
  if (!testUploadDir) {
    throw new Error("test upload dir not initialized");
  }
  return testUploadDir;
}

function prismaMock(row?: Record<string, unknown>) {
  const mock = {
    shopSettings: {
      findUnique: vi.fn(async () => ({ tradeInAutoPurgeYears: null })),
    },
    tradeIn: {
      findUnique: vi.fn(async () => ({ id: "ti-1" })),
    },
    tradeInDocumentAccessLog: {
      create: vi.fn(async () => ({})),
    },
    tradeInDocumentAttachment: {
      create: vi.fn(({ data }: { data: Record<string, unknown> }) => {
        writtenPaths.push(String(data.encryptedPath));
        return Promise.resolve(data);
      }),
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => row),
      update: vi.fn(async () => ({})),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(mock)),
  };
  return mock as never;
}

describe("anexos digitais da retoma cifrados em disco", () => {
  it("grava cifrado, lê com registo de acesso e apaga com registo", async () => {
    const prisma = prismaMock();
    const saved = await saveTradeInDocument(
      prisma,
      "ti-1",
      {
        buffer: Buffer.from("%PDF-1.4\ndocumento de identificação secreto"),
        fileName: "cc.pdf",
        kind: "ID_DOCUMENT",
        mimeType: "application/pdf",
      },
      "user-1"
    );
    const encryptedPath = writtenPaths[0];
    const encrypted = await readFile(String(encryptedPath));
    expect(encrypted.toString("utf8")).not.toContain(
      "documento de identificação secreto"
    );

    const row = {
      encryptedPath: String(encryptedPath),
      fileName: "cc.pdf",
      id: saved.id,
      mimeType: "application/pdf",
      deletedAt: null,
    };
    const prisma2 = prismaMock(row);
    const read = await readTradeInDocument(prisma2, saved.id, "user-2");
    expect(read.buffer.toString()).toBe(
      "%PDF-1.4\ndocumento de identificação secreto"
    );
    expect(read.safeInline).toBe(true);
    expect(
      (
        prisma2 as {
          tradeInDocumentAccessLog: { create: ReturnType<typeof vi.fn> };
        }
      ).tradeInDocumentAccessLog.create
    ).toHaveBeenCalledWith({
      data: { action: "VIEW", attachmentId: saved.id, userId: "user-2" },
    });

    await deleteTradeInDocument(prisma2, saved.id, "user-3");
    expect(
      (
        prisma2 as {
          tradeInDocumentAccessLog: { create: ReturnType<typeof vi.fn> };
        }
      ).tradeInDocumentAccessLog.create
    ).toHaveBeenCalledWith({
      data: { action: "DELETE", attachmentId: saved.id, userId: "user-3" },
    });
    await expect(readFile(String(encryptedPath))).rejects.toThrow();
  });

  it("marca os metadados como apagados antes de remover o ficheiro", async () => {
    const prisma = prismaMock();
    const saved = await saveTradeInDocument(
      prisma,
      "ti-1",
      {
        buffer: Buffer.from("%PDF-1.4\nconteúdo válido"),
        fileName: "cc.pdf",
        kind: "ID_DOCUMENT",
        mimeType: "application/pdf",
      },
      "user-1"
    );
    const encryptedPath = String(writtenPaths[0]);
    const row = {
      encryptedPath,
      fileName: "cc.pdf",
      id: saved.id,
      mimeType: "application/pdf",
      deletedAt: null,
    };
    const prisma2 = prismaMock(row);
    let fileExistedAtMetadataUpdate = false;
    (
      prisma2 as {
        tradeInDocumentAttachment: { update: ReturnType<typeof vi.fn> };
      }
    ).tradeInDocumentAttachment.update.mockImplementation(async () => {
      fileExistedAtMetadataUpdate = await readFile(encryptedPath).then(
        () => true,
        () => false
      );
      return {};
    });

    await deleteTradeInDocument(prisma2, saved.id, "user-3");

    expect(fileExistedAtMetadataUpdate).toBe(true);
    await expect(readFile(encryptedPath)).rejects.toThrow();
  });

  it("rejeita um ficheiro com MIME falsificado no upload", async () => {
    const prisma = prismaMock();
    await expect(
      saveTradeInDocument(
        prisma,
        "ti-1",
        {
          buffer: Buffer.from("<html><script>alert(1)</script></html>"),
          fileName: "cc.pdf",
          kind: "ID_DOCUMENT",
          mimeType: "application/pdf",
        },
        "user-1"
      )
    ).rejects.toMatchObject({ code: "INVALID_FILE_TYPE" });
  });

  it("não serve inline um anexo antigo cuja assinatura não corresponde ao MIME", async () => {
    const prisma = prismaMock();
    const saved = await saveTradeInDocument(
      prisma,
      "ti-1",
      {
        buffer: Buffer.from("%PDF-1.4\nconteúdo válido"),
        fileName: "cc.pdf",
        kind: "ID_DOCUMENT",
        mimeType: "application/pdf",
      },
      "user-1"
    );
    const encryptedPath = String(writtenPaths[0]);
    await writeFile(
      encryptedPath,
      encryptBuffer(Buffer.from("<html><script>alert(1)</script></html>")),
      { mode: 0o600 }
    );
    const row = {
      encryptedPath,
      fileName: "cc.pdf",
      id: saved.id,
      mimeType: "application/pdf",
      deletedAt: null,
    };
    const read = await readTradeInDocument(prismaMock(row), saved.id, "user-2");
    expect(read.safeInline).toBe(false);
    expect(read.mimeType).toBe("application/octet-stream");
  });

  it("rejeita um ficheiro cifrado adulterado e regista o acesso falhado", async () => {
    const prisma = prismaMock();
    const saved = await saveTradeInDocument(
      prisma,
      "ti-1",
      {
        buffer: Buffer.from("%PDF-1.4\nconteúdo válido"),
        fileName: "cc.pdf",
        kind: "ID_DOCUMENT",
        mimeType: "application/pdf",
      },
      "user-1"
    );
    const encryptedPath = String(writtenPaths[0]);
    const encrypted = await readFile(encryptedPath);
    encrypted[encrypted.length - 1] = encrypted.at(-1) === 0 ? 1 : 0;
    await writeFile(encryptedPath, encrypted, { mode: 0o600 });
    const row = {
      encryptedPath,
      fileName: "cc.pdf",
      id: saved.id,
      mimeType: "application/pdf",
      deletedAt: null,
    };
    const prisma2 = prismaMock(row);

    await expect(
      readTradeInDocument(prisma2, saved.id, "user-2")
    ).rejects.toMatchObject({ code: "TRADE_IN_DOCUMENT_UNREADABLE" });
    expect(
      (
        prisma2 as {
          tradeInDocumentAccessLog: { create: ReturnType<typeof vi.fn> };
        }
      ).tradeInDocumentAccessLog.create
    ).toHaveBeenCalledWith({
      data: { action: "VIEW_FAILED", attachmentId: saved.id, userId: "user-2" },
    });
  });

  it("purga automática não corre quando está desligada", async () => {
    const prisma = prismaMock();
    await expect(purgeExpiredTradeInDocuments(prisma)).resolves.toBe(0);
    expect(
      (
        prisma as {
          tradeInDocumentAttachment: { findMany: ReturnType<typeof vi.fn> };
        }
      ).tradeInDocumentAttachment.findMany
    ).not.toHaveBeenCalled();
  });

  it("reconciliação apaga órfãos com mais de 24 h e mantém os recentes", async () => {
    const prisma = prismaMock();
    const dir = path.join(currentUploadDir(), "trade-in-documents");
    await mkdir(dir, { recursive: true });
    const old_orphan = path.join(dir, "orpha-old-test.bin");
    const young_orphan = path.join(dir, "orpha-young-test.bin");
    writtenPaths.push(old_orphan, young_orphan);
    await writeFile(old_orphan, encryptBuffer(Buffer.from("x")));
    await writeFile(young_orphan, encryptBuffer(Buffer.from("x")));
    for (const name of ["f1.bin", "f2.bin", "f3.bin", "f4.bin", "f5.bin"]) {
      const filler = path.join(dir, name);
      writtenPaths.push(filler);
      await writeFile(filler, encryptBuffer(Buffer.from("x")));
    }
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(old_orphan, twoDaysAgo, twoDaysAgo);

    const log = { error: vi.fn(), warn: vi.fn() };
    const result = await reconcileTradeInDocuments(prisma, log as never);

    expect(result.orphansRemoved).toBe(1);
    // o órfão velho saiu do disco; o recente fica (upload pode estar em curso)
    await expect(readFile(old_orphan)).rejects.toThrow();
    await expect(readFile(young_orphan)).resolves.toBeInstanceOf(Buffer);
  });

  it("reconciliação avisa no log quando um registo ativo não tem ficheiro", async () => {
    const missingRow = {
      deletedAt: null,
      encryptedPath: "/inexistente/nao-existe-test.bin",
      fileName: "cc.pdf",
      id: "att-1",
      tradeInId: "ti-1",
    };
    const prisma = prismaMock(missingRow);
    (
      prisma as {
        tradeInDocumentAttachment: {
          findMany: ReturnType<typeof vi.fn>;
        };
      }
    ).tradeInDocumentAttachment.findMany.mockResolvedValue([missingRow]);

    const log = { error: vi.fn(), warn: vi.fn() };
    const result = await reconcileTradeInDocuments(prisma, log as never);

    expect(result.missingFiles).toBe(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentId: "att-1", tradeInId: "ti-1" }),
      expect.stringContaining("without file")
    );
  });

  it("reconciliação não avisa quando a purga já marcou o registo como apagado", async () => {
    const purgedRow = {
      deletedAt: null,
      encryptedPath: "/inexistente/purgado-test.bin",
      fileName: "cc.pdf",
      id: "att-purged",
      tradeInId: "ti-1",
    };
    const prisma = prismaMock(purgedRow);
    const attachment = (
      prisma as {
        tradeInDocumentAttachment: {
          findMany: ReturnType<typeof vi.fn>;
          findUnique: ReturnType<typeof vi.fn>;
        };
      }
    ).tradeInDocumentAttachment;
    attachment.findMany.mockResolvedValue([purgedRow]);
    attachment.findUnique.mockResolvedValue({ deletedAt: new Date() });

    const log = { error: vi.fn(), warn: vi.fn() };
    const result = await reconcileTradeInDocuments(prisma, log as never);

    expect(result.missingFiles).toBe(0);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("reconciliação não toca em ficheiros com registo ativo", async () => {
    const prisma = prismaMock();
    const dir = path.join(currentUploadDir(), "trade-in-documents");
    await mkdir(dir, { recursive: true });
    const linked = path.join(dir, "att-1.bin");
    writtenPaths.push(linked);
    await writeFile(linked, encryptBuffer(Buffer.from("x")));
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(linked, twoDaysAgo, twoDaysAgo);
    (
      prisma as {
        tradeInDocumentAttachment: {
          findMany: ReturnType<typeof vi.fn>;
        };
      }
    ).tradeInDocumentAttachment.findMany.mockResolvedValue([
      {
        deletedAt: null,
        encryptedPath: linked,
        fileName: "cc.pdf",
        id: "att-1",
        tradeInId: "ti-1",
      },
    ]);

    const log = { error: vi.fn(), warn: vi.fn() };
    const result = await reconcileTradeInDocuments(prisma, log as never);

    expect(result.orphansRemoved).toBe(0);
    expect(result.missingFiles).toBe(0);
    await expect(readFile(linked)).resolves.toBeInstanceOf(Buffer);
  });

  it("com UPLOAD_DIR mudado mantém o ficheiro ativo identificado pelo nome", async () => {
    const prisma = prismaMock();
    const dir = path.join(currentUploadDir(), "trade-in-documents");
    await mkdir(dir, { recursive: true });
    const linked = path.join(dir, "att-moved.bin");
    writtenPaths.push(linked);
    await writeFile(linked, encryptBuffer(Buffer.from("x")));
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(linked, twoDaysAgo, twoDaysAgo);
    (
      prisma as {
        tradeInDocumentAttachment: {
          findMany: ReturnType<typeof vi.fn>;
        };
      }
    ).tradeInDocumentAttachment.findMany.mockResolvedValue([
      {
        deletedAt: null,
        encryptedPath: "/uploads-antigos/trade-in-documents/att-moved.bin",
        fileName: "cc.pdf",
        id: "att-moved",
        tradeInId: "ti-1",
      },
    ]);

    const log = { error: vi.fn(), warn: vi.fn() };
    const result = await reconcileTradeInDocuments(prisma, log as never);

    expect(result.orphansRemoved).toBe(0);
    expect(log.error).not.toHaveBeenCalled();
    await expect(readFile(linked)).resolves.toBeInstanceOf(Buffer);
  });

  it("a trava de segurança não apaga nada quando nenhuma linha ativa tem ficheiro", async () => {
    const prisma = prismaMock();
    const dir = path.join(currentUploadDir(), "trade-in-documents");
    await mkdir(dir, { recursive: true });
    const orphan = path.join(dir, "orphan-brake.bin");
    writtenPaths.push(orphan);
    await writeFile(orphan, encryptBuffer(Buffer.from("x")));
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(orphan, twoDaysAgo, twoDaysAgo);
    (
      prisma as {
        tradeInDocumentAttachment: {
          findMany: ReturnType<typeof vi.fn>;
        };
      }
    ).tradeInDocumentAttachment.findMany.mockResolvedValue([
      {
        deletedAt: null,
        encryptedPath: "/inexistente/att-missing.bin",
        fileName: "cc.pdf",
        id: "att-missing",
        tradeInId: "ti-1",
      },
    ]);

    const log = { error: vi.fn(), warn: vi.fn() };
    const result = await reconcileTradeInDocuments(prisma, log as never);

    expect(result.orphansRemoved).toBe(0);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ orphanCandidates: 1 }),
      expect.stringContaining("safety brake")
    );
    await expect(readFile(orphan)).resolves.toBeInstanceOf(Buffer);
  });

  it("purga automática só procura expirados quando está ligada", async () => {
    const prisma = prismaMock();
    (
      prisma as {
        shopSettings: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).shopSettings.findUnique.mockResolvedValue({ tradeInAutoPurgeYears: 5 });
    await expect(purgeExpiredTradeInDocuments(prisma)).resolves.toBe(0);
    expect(
      (
        prisma as {
          tradeInDocumentAttachment: { findMany: ReturnType<typeof vi.fn> };
        }
      ).tradeInDocumentAttachment.findMany
    ).toHaveBeenCalled();
  });
});
