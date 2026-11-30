import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { AppError } from "@shared/errors/app-error.js";
import { confirmSupplierInvoiceSchema } from "@shared/schemas/supplier-invoice.schema";
import { validateSupplierInvoiceHeader } from "@shared/supplier-invoice-qr";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { loadEnv } from "../config/env.js";
import { requirePermission } from "../middlewares/rbac.js";
import {
  confirmSupplierInvoice,
  findDuplicateSupplierInvoice,
  getSupplierInvoice,
  listSupplierInvoices,
  supplierInvoiceModuleEnabled,
  supplierReferenceSuggestion,
} from "../services/supplier-invoice.service.js";
import { validateMagicBytes } from "../utils/file-validation.js";
import { isModuleEnabled } from "../utils/modules.js";
import { parseInput } from "../utils/parse-input.js";
import { getRole, getUserId } from "../utils/request.js";

const MODULE = "invoicing";
const TAX_ID_RE = /^\d{9,30}$/;
const UPLOAD_SUBDIR = "supplier-invoices";
const ALLOWED_MIMES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

function extFromMime(mime: string): string {
  if (mime === "application/pdf") {
    return "pdf";
  }
  if (mime === "image/png") {
    return "png";
  }
  if (mime === "image/webp") {
    return "webp";
  }
  return "jpg";
}

async function assertModule(app: Parameters<FastifyPluginAsync>[0]) {
  const settings = await app.prisma.shopSettings.findUnique({
    select: { cloudEntitlements: true, cloudSyncedAt: true },
    where: { id: "default" },
  });
  if (!isModuleEnabled(settings, MODULE)) {
    throw new AppError("CLOUD_MODULE_REQUIRED", { module: MODULE });
  }
}

async function canViewCost(
  app: Parameters<FastifyPluginAsync>[0],
  req: FastifyRequest
) {
  return (
    await app.auth.api.userHasPermission({
      body: { permissions: { parts: ["viewCost"] }, role: getRole(req) },
    })
  ).success;
}

const COST_RESPONSE_KEYS = new Set([
  "costPrice",
  "discountPercent",
  "effectiveUnitCost",
  "lineGross",
  "lineNet",
  "lineTax",
  "rawQr",
  "shippingNet",
  "shippingTax",
  "taxBreakdown",
  "totalGross",
  "totalNet",
  "totalTax",
  "unitCost",
  "withholdingTax",
]);

function stripCosts<T>(value: T, allowed: boolean): T {
  if (allowed) {
    return value;
  }
  return JSON.parse(
    JSON.stringify(value, (key, current) =>
      COST_RESPONSE_KEYS.has(key) ? undefined : current
    )
  ) as T;
}

// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const supplierInvoicesRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", requirePermission({ parts: ["viewCatalog"] }));

  app.get("/status", async () => ({
    enabled: await supplierInvoiceModuleEnabled(app.prisma),
    module: MODULE,
  }));

  app.get("/", async (req) => {
    await assertModule(app);
    const query = parseInput(
      z.object({
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(30),
      }),
      req.query
    );
    const result = await listSupplierInvoices(app.prisma, query);
    const allowed = await canViewCost(app, req);
    return {
      data: result.data.map((invoice) => stripCosts(invoice, allowed)),
      nextCursor: result.nextCursor,
    };
  });

  app.get("/reference-suggestions", async (req) => {
    await assertModule(app);
    const query = parseInput(
      z.object({
        reference: z.string().trim().min(1).max(120),
        supplierTaxId: z.string().trim().min(9).max(30),
      }),
      req.query
    );
    return { data: await supplierReferenceSuggestion(app.prisma, query) };
  });

  app.get("/supplier-lookup", async (req) => {
    await assertModule(app);
    const query = parseInput(
      z.object({
        taxId: z.string().trim().regex(TAX_ID_RE),
      }),
      req.query
    );
    const supplier = await app.prisma.supplier.findFirst({
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true, taxId: true },
      where: { isActive: true, taxId: query.taxId },
    });
    return { data: supplier };
  });

  app.get("/:id", async (req) => {
    await assertModule(app);
    const { id } = req.params as { id: string };
    return {
      data: stripCosts(
        await getSupplierInvoice(app.prisma, id),
        await canViewCost(app, req)
      ),
    };
  });

  app.get(
    "/:id/attachment",
    { preHandler: requirePermission({ parts: ["viewCost"] }) },
    async (req, reply) => {
      await assertModule(app);
      const { id } = req.params as { id: string };
      const invoice = await app.prisma.supplierInvoice.findUnique({
        select: {
          attachmentMime: true,
          attachmentName: true,
          attachmentPath: true,
        },
        where: { id },
      });
      if (!(invoice?.attachmentPath && invoice.attachmentMime)) {
        throw new AppError("NOT_FOUND");
      }
      const relative = invoice.attachmentPath;
      if (
        !relative.startsWith(`${UPLOAD_SUBDIR}/`) ||
        relative.includes("..") ||
        path.basename(relative) !== relative.slice(UPLOAD_SUBDIR.length + 1)
      ) {
        throw new AppError("NOT_FOUND");
      }
      const file = await fs.readFile(
        path.join(path.resolve(loadEnv().UPLOAD_DIR), relative)
      );
      const safeName = (invoice.attachmentName ?? "fatura")
        .replace(/[\r\n";\\]/g, "_")
        .slice(0, 120);
      return reply
        .header("content-disposition", `inline; filename="${safeName}"`)
        .type(invoice.attachmentMime)
        .send(file);
    }
  );

  app.post(
    "/validate-header",
    { preHandler: requirePermission({ parts: ["manageCatalog"] }) },
    async (req) => {
      await assertModule(app);
      const input = parseInput(
        z.object({
          buyerTaxId: z.string().trim().max(30).nullish(),
          documentNumber: z.string().trim().min(1).max(60),
          documentStatus: z.string().trim().max(1).default("N"),
          documentType: z.string().trim().min(1).max(2),
          supplierTaxId: z.string().trim().regex(TAX_ID_RE),
        }),
        req.body
      );
      const settings = await app.prisma.shopSettings.findUnique({
        select: { shopTaxId: true },
        where: { id: "default" },
      });
      const validation = validateSupplierInvoiceHeader(
        {
          buyerTaxId: input.buyerTaxId ?? "",
          documentType: input.documentType,
          status: input.documentStatus,
        },
        settings?.shopTaxId
      );
      const [supplier, duplicate] = await Promise.all([
        app.prisma.supplier.findFirst({
          orderBy: { createdAt: "asc" },
          select: { id: true, name: true, taxId: true },
          where: { isActive: true, taxId: input.supplierTaxId },
        }),
        findDuplicateSupplierInvoice(
          app.prisma,
          input.supplierTaxId,
          input.documentNumber
        ),
      ]);
      return {
        data: {
          ...validation,
          duplicate,
          supplier,
        },
      };
    }
  );

  app.post(
    "/attachments",
    { preHandler: requirePermission({ parts: ["manageCatalog"] }) },
    async (req, reply) => {
      await assertModule(app);
      const file = await req.file();
      if (!file) {
        throw new AppError("NO_FILE_UPLOADED");
      }
      if (!ALLOWED_MIMES.has(file.mimetype)) {
        throw new AppError("INVALID_FILE_TYPE");
      }
      const buffer = await file.toBuffer();
      const valid =
        file.mimetype === "application/pdf"
          ? buffer.subarray(0, 5).toString("ascii") === "%PDF-"
          : validateMagicBytes(buffer, file.mimetype);
      if (!valid) {
        throw new AppError("INVALID_FILE_CONTENT");
      }
      const filename = `${crypto.randomUUID()}.${extFromMime(file.mimetype)}`;
      const dir = path.join(path.resolve(loadEnv().UPLOAD_DIR), UPLOAD_SUBDIR);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, filename), buffer);
      return reply.status(201).send({
        data: {
          mime: file.mimetype,
          name: file.filename || filename,
          path: `${UPLOAD_SUBDIR}/${filename}`,
        },
      });
    }
  );

  app.post(
    "/",
    { preHandler: requirePermission({ parts: ["manageCatalog"] }) },
    async (req, reply) => {
      await assertModule(app);
      const input = parseInput(confirmSupplierInvoiceSchema, req.body);
      if (input.attachment) {
        const expectedExt = extFromMime(input.attachment.mime);
        const actualExt = input.attachment.path.split(".").at(-1);
        if (
          !(
            actualExt === expectedExt ||
            (expectedExt === "jpg" && actualExt === "jpeg")
          )
        ) {
          throw new AppError("VALIDATION_ERROR");
        }
        const attachmentFile = path.join(
          path.resolve(loadEnv().UPLOAD_DIR),
          input.attachment.path
        );
        await fs.stat(attachmentFile).catch(() => {
          throw new AppError("VALIDATION_ERROR");
        });
      }
      const invoice = await confirmSupplierInvoice(
        app.prisma,
        input,
        getUserId(req)
      );
      return reply.status(201).send({
        data: stripCosts(invoice, await canViewCost(app, req)),
      });
    }
  );
};
