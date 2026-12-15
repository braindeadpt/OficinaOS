import { AppError } from "@shared/errors/app-error.js";
import { decryptSecret } from "../../lib/crypto.js";
import { getOrCreateShopSettings } from "../../repositories/settings.repository.js";
import type { DbClient } from "../../repositories/types.js";
import { cloudFetch } from "../cloud.service.js";
import {
  type CloudInvoicingConnection,
  type CloudMoloniCompany,
  type CloudMoloniConfigCheck,
  type CloudMoloniOptions,
  type CloudVendusOptions,
  createCloudInvoicingProvider,
} from "./cloud.provider.js";
import type { ExternalTax } from "./provider.js";
import { ProviderError } from "./provider.js";

function cloudError(body: unknown): Record<string, unknown> | null {
  const error = (body as { error?: unknown } | null)?.error;
  return error && typeof error === "object" && !Array.isArray(error)
    ? (error as Record<string, unknown>)
    : null;
}

function cloudErrorCode(body: unknown): string | null {
  const code = cloudError(body)?.code;
  return typeof code === "string" ? code : null;
}

function cloudErrorReferences(body: unknown): string[] {
  const references = cloudError(body)?.references;
  return Array.isArray(references)
    ? references.filter(
        (reference): reference is string => typeof reference === "string"
      )
    : [];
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

async function cloudInvoicingProvider(prisma: DbClient) {
  const { apiUrl, token } = await cloudInvoicingAuth(prisma);
  return createCloudInvoicingProvider({ apiUrl, token });
}

export async function getCloudInvoicingConnection(
  prisma: DbClient
): Promise<CloudInvoicingConnection> {
  return await (await cloudInvoicingProvider(prisma)).fetchConnection();
}

async function callMoloniEndpoint<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof ProviderError) {
      throw new AppError(
        err.kind === "network" ? "CLOUD_UNREACHABLE" : "CLOUD_REQUEST_FAILED"
      );
    }
    throw err;
  }
}

export async function startCloudMoloni(
  prisma: DbClient
): Promise<{ authorizeUrl: string }> {
  return await callMoloniEndpoint(async () =>
    (await cloudInvoicingProvider(prisma)).startMoloni()
  );
}

export async function listCloudMoloniCompanies(
  prisma: DbClient
): Promise<CloudMoloniCompany[]> {
  return await callMoloniEndpoint(async () =>
    (await cloudInvoicingProvider(prisma)).listMoloniCompanies()
  );
}

export async function listCloudMoloniOptions(
  prisma: DbClient,
  companyId: string
): Promise<CloudMoloniOptions> {
  return await callMoloniEndpoint(async () =>
    (await cloudInvoicingProvider(prisma)).listMoloniOptions(companyId)
  );
}

export async function checkCloudMoloniConfig(
  prisma: DbClient,
  taxId?: string
): Promise<CloudMoloniConfigCheck> {
  return await callMoloniEndpoint(async () =>
    (await cloudInvoicingProvider(prisma)).checkMoloniConfig(taxId)
  );
}

export async function listCloudInvoicingTaxes(
  prisma: DbClient
): Promise<ExternalTax[]> {
  return await callMoloniEndpoint(async () =>
    (await cloudInvoicingProvider(prisma)).listTaxes()
  );
}

export async function chooseCloudMoloniCompany(
  prisma: DbClient,
  input: { companyId: string; documentSetId: string; paymentMethodId: string }
): Promise<void> {
  await callMoloniEndpoint(async () =>
    (await cloudInvoicingProvider(prisma)).chooseMoloniCompany(input)
  );
}

/** Códigos de cliente sincronizados pertencem à conta/serviço anterior —
 * depois de uma mudança nunca podem ser enviados ao serviço novo. */
export async function clearInvoicingCustomerCodes(
  prisma: DbClient
): Promise<void> {
  await prisma.customer.updateMany({
    data: { invoicingClientCode: null },
    where: { invoicingClientCode: { not: null } },
  });
}

function invalidVendusConfigurationError(body: unknown): AppError {
  const message = cloudError(body)?.message;
  const text = typeof message === "string" ? message : "";
  if (text.includes("caixa")) {
    return new AppError("VALIDATION_ERROR", {
      errors: { vendusRegisterId: ["validations.vendus_register_not_api"] },
    });
  }
  if (text.includes("meio de pagamento")) {
    return new AppError("VALIDATION_ERROR", {
      errors: {
        vendusPaymentMethodId: ["validations.vendus_payment_method_inactive"],
      },
    });
  }
  return new AppError("VALIDATION_ERROR");
}

function throwCloudCredentialError(status: number, body: unknown): never {
  const code = cloudErrorCode(body);
  if (status === 400 && code === "INVALID_CREDENTIALS") {
    throw new AppError("VALIDATION_ERROR", {
      errors: { apiKey: ["validations.invoicing_credentials_rejected"] },
    });
  }
  if (status === 400 && code === "INVALID_BODY") {
    throw invalidVendusConfigurationError(body);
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
  if (status === 409 && code === "INVOICING_PENDING_ISSUANCE") {
    throw new AppError("INVOICING_PENDING_ISSUANCE", {
      references: cloudErrorReferences(body),
    });
  }
  if (status === 409 && code === "INVOICING_NEEDS_REAUTH") {
    throw new AppError("INVOICING_NEEDS_REAUTH");
  }
  if (status === 409 && code === "INVOICING_CAPABILITY_UNAVAILABLE") {
    throw new AppError("INVOICING_CAPABILITY_UNAVAILABLE");
  }
  if (status === 503 && code === "MOLONI_NOT_CONFIGURED") {
    throw new AppError("MOLONI_NOT_CONFIGURED");
  }
  if (status === 429) {
    throw new AppError("RATE_LIMITED");
  }
  throw new AppError("CLOUD_REQUEST_FAILED");
}

export async function listCloudVendusOptions(
  prisma: DbClient,
  apiKey: string
): Promise<CloudVendusOptions> {
  // Só uma rejeição explícita da chave (400 INVALID_CREDENTIALS) pode ser
  // apresentada como "chave rejeitada"; falhas de rede ou da Cloud têm de
  // chegar ao utilizador como indisponibilidade, nunca como culpa da chave.
  try {
    return await (await cloudInvoicingProvider(prisma)).listVendusOptions(
      apiKey
    );
  } catch (err) {
    if (err instanceof ProviderError) {
      const upstream = err.upstream as {
        code?: unknown;
        error?: { code?: unknown };
      } | null;
      let upstreamCode: string | null = null;
      if (typeof upstream?.code === "string") {
        upstreamCode = upstream.code;
      } else if (typeof upstream?.error?.code === "string") {
        upstreamCode = upstream.error.code;
      }
      if (
        err.providerStatus === 400 &&
        upstreamCode === "INVALID_CREDENTIALS"
      ) {
        throw new AppError("VALIDATION_ERROR", {
          errors: { apiKey: ["validations.invoicing_credentials_rejected"] },
        });
      }
      throw new AppError(
        err.kind === "network" ? "CLOUD_UNREACHABLE" : "CLOUD_REQUEST_FAILED"
      );
    }
    throw err;
  }
}

export async function saveCloudVendusCredentials(
  prisma: DbClient,
  input: {
    apiKey: string;
    mode: "normal" | "tests";
    paymentMethodId: string;
    registerId: string;
  }
): Promise<void> {
  const { apiUrl, token } = await cloudInvoicingAuth(prisma);
  const res = await cloudFetch(apiUrl, "/shops/invoicing-credentials", {
    body: {
      apiKey: input.apiKey,
      mode: input.mode,
      paymentMethodId: input.paymentMethodId,
      provider: "vendus",
      registerId: input.registerId,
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
