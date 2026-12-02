import { AppError } from "@shared/errors/app-error.js";
import { decryptSecret } from "../../lib/crypto.js";
import { getOrCreateShopSettings } from "../../repositories/settings.repository.js";
import type { DbClient } from "../../repositories/types.js";
import { cloudFetch } from "../cloud.service.js";
import {
  type CloudInvoicingConnection,
  createCloudInvoicingProvider,
} from "./cloud.provider.js";

function cloudErrorCode(body: unknown): string | null {
  const error = (body as { error?: { code?: unknown } } | null)?.error;
  return typeof error?.code === "string" ? error.code : null;
}

async function cloudInvoicingAuth(prisma: DbClient): Promise<{
  apiUrl: string;
  token: string;
}> {
  const settings = await getOrCreateShopSettings(prisma);
  if (!(settings.cloudApiUrl && settings.cloudShopTokenEncrypted)) {
    throw new AppError("CLOUD_NOT_PAIRED");
  }
  const token = decryptSecret(settings.cloudShopTokenEncrypted);
  if (!token) {
    throw new AppError("CLOUD_NOT_PAIRED");
  }
  return { apiUrl: settings.cloudApiUrl, token };
}

export async function getCloudInvoicingConnection(
  prisma: DbClient
): Promise<CloudInvoicingConnection> {
  const { apiUrl, token } = await cloudInvoicingAuth(prisma);
  return await createCloudInvoicingProvider({
    apiUrl,
    token,
  }).fetchConnection();
}

function throwCloudCredentialError(status: number, body: unknown): never {
  const code = cloudErrorCode(body);
  if (status === 400 && code === "INVALID_CREDENTIALS") {
    throw new AppError("VALIDATION_ERROR", {
      errors: { apiKey: ["validations.invoicing_credentials_rejected"] },
    });
  }
  if (status === 400) {
    throw new AppError("VALIDATION_ERROR");
  }
  if (status === 401) {
    throw new AppError("CLOUD_TOKEN_REJECTED");
  }
  if (
    status === 403 &&
    (code === "MODULE_NOT_ENTITLED" || code === "ACCOUNT_KIND_MODULE_DENIED")
  ) {
    throw new AppError("CLOUD_MODULE_REQUIRED");
  }
  if (status === 429) {
    throw new AppError("RATE_LIMITED");
  }
  throw new AppError("CLOUD_REQUEST_FAILED");
}

export async function saveCloudInvoicingCredentials(
  prisma: DbClient,
  input: { account: string; apiKey: string }
): Promise<void> {
  const { apiUrl, token } = await cloudInvoicingAuth(prisma);
  const res = await cloudFetch(apiUrl, "/shops/invoicing-credentials", {
    body: {
      account: input.account,
      apiKey: input.apiKey,
      provider: "invoicexpress",
    },
    method: "POST",
    token,
  }).catch(() => null);
  if (!res) {
    throw new AppError("CLOUD_UNREACHABLE");
  }
  if (!res.ok) {
    throwCloudCredentialError(res.status, res.body);
  }
}

export async function deleteCloudInvoicingCredentials(
  prisma: DbClient
): Promise<void> {
  const { apiUrl, token } = await cloudInvoicingAuth(prisma);
  const res = await cloudFetch(apiUrl, "/shops/invoicing-credentials", {
    method: "DELETE",
    token,
  }).catch(() => null);
  if (!res) {
    throw new AppError("CLOUD_UNREACHABLE");
  }
  if (!res.ok) {
    throwCloudCredentialError(res.status, res.body);
  }
}
