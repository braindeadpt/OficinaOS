import type { Prisma, PrismaClient } from "@generated/client";
import { effectiveDialCode } from "@shared/constants/countries.js";
import { AppError } from "@shared/errors/app-error.js";
import type {
  CreateCustomerInput,
  CustomerListQueryInput,
  CustomerSearchQueryInput,
  UpdateCustomerInput,
} from "@shared/schemas/customer.schema";
import {
  MIN_PHONE_SEARCH_DIGITS,
  normalizePhoneE164,
  phoneSearchDigits,
} from "@shared/utils/phone";
import {
  count as customerCount,
  findMany as customerFindMany,
  findUnique as customerFindUnique,
  groupByConsent as customerGroupByConsent,
  search as customerSearch,
  update as customerUpdate,
  upsert as customerUpsert,
  findByNormalizedPhone,
  findIdsByPhoneDigits,
  findUniqueWithJobs,
} from "../repositories/customer.repository.js";

function omitCustomerFileFields<T extends Record<string, unknown>>(row: T) {
  const { address: _address, notes: _notes, ...rest } = row;
  return rest;
}

/** Upper bound on phone matches folded into a search; plenty for a shop. */
const PHONE_MATCH_LIMIT = 200;

/** Indicativo da loja para normalização E.164 e pesquisa (fallback +351). */
async function shopDialCode(prisma: PrismaClient): Promise<string> {
  const settings = await prisma.shopSettings.findUnique({
    select: { countryCode: true },
    where: { id: "default" },
  });
  return effectiveDialCode(settings?.countryCode);
}

/**
 * Customers whose phone matches `term` ignoring spaces and a +351/00351
 * prefix, as an extra OR branch. null when the term is not phone-like.
 */
async function phoneMatchClause(
  prisma: PrismaClient,
  term: string
): Promise<Prisma.CustomerWhereInput | null> {
  const dial = await shopDialCode(prisma);
  const digits = phoneSearchDigits(term, dial);
  if (digits.length < MIN_PHONE_SEARCH_DIGITS) {
    return null;
  }
  // Names don't carry digits; a term that is mostly letters is a name.
  const letters = term.replace(/[^\p{L}]/gu, "").length;
  if (letters > 0) {
    return null;
  }
  const ids = await findIdsByPhoneDigits(
    prisma,
    digits,
    PHONE_MATCH_LIMIT,
    dial
  );
  return ids.length > 0 ? { id: { in: ids } } : null;
}

function buildReuseUpdateData(
  input: CreateCustomerInput,
  canEditExisting: boolean,
  canWritePersonalData: boolean
): Record<string, unknown> {
  const updateData: Record<string, unknown> = {};
  if (!canEditExisting) {
    return updateData;
  }
  const email = input.email?.trim() || null;
  if (email) {
    updateData.email = email;
  }
  // Granting consent via the quick-add upsert is fine; revoking is not — a
  // quick-add form with the box unchecked must not silently opt out an
  // existing opted-in customer. Revocation goes through update().
  if (input.whatsappConsent) {
    updateData.whatsappConsent = true;
    updateData.whatsappConsentAt = new Date();
  }
  const taxId = input.taxId?.trim() || null;
  if (taxId) {
    updateData.taxId = taxId;
  }
  const address = input.address?.trim() || null;
  const notes = input.notes?.trim() || null;
  if (canWritePersonalData && address) {
    updateData.address = address;
  }
  if (canWritePersonalData && notes) {
    updateData.notes = notes;
  }
  return updateData;
}

export async function create(
  prisma: PrismaClient,
  input: CreateCustomerInput,
  options: { canEditExisting?: boolean; canWritePersonalData?: boolean } = {}
) {
  const email = input.email?.trim() || null;

  // Same phone in another format ("912 345 678" vs "912345678") would slip
  // past the unique index and create a duplicate customer. Surface the
  // existing one instead; the caller can explicitly opt to reuse it. Numbers
  // are stored in E.164 (issue #77): national input gets the shop's dial
  // code, and the dedupe lookup matches legacy rows written without it.
  const dial = await shopDialCode(prisma);
  const e164 = normalizePhoneE164(input.phone, dial);
  const existing = await findByNormalizedPhone(
    prisma,
    e164,
    dial,
    input.phone.replace(/\D/g, "")
  );
  if (existing && !input.useExisting) {
    throw new AppError("DUPLICATE_CUSTOMER_PHONE", {
      existingCustomerId: existing.id,
      existingCustomerName: existing.name,
    });
  }

  // Only reached for an existing customer the caller chose to reuse — keep
  // their name, fill in what the form added. Reusing a match is part of
  // create, but changing it is an edit; create-only roles must not overwrite
  // customer-file data through quick-add.
  const canEditExisting = existing && options.canEditExisting === true;
  const canWritePersonalData = options.canWritePersonalData === true;
  const address = input.address?.trim() || null;
  const notes = input.notes?.trim() || null;
  if (!(existing || canWritePersonalData) && (address || notes)) {
    throw new AppError("CUSTOMER_PERSONAL_FIELDS_FORBIDDEN");
  }
  const taxId = input.taxId?.trim() || null;
  const updateData = buildReuseUpdateData(
    input,
    canEditExisting === true,
    canWritePersonalData
  );

  const phone = existing?.phone ?? e164;
  return await customerUpsert(prisma, { phone }, updateData, {
    email,
    name: input.name,
    phone,
    taxId,
    address: canWritePersonalData ? address : null,
    notes: canWritePersonalData ? notes : null,
    whatsappConsent: input.whatsappConsent ?? false,
    whatsappConsentAt: input.whatsappConsent ? new Date() : null,
  });
}

export async function update(
  prisma: PrismaClient,
  id: string,
  data: UpdateCustomerInput
) {
  const existing = await customerFindUnique(prisma, id);
  if (!existing) {
    return null;
  }

  const updateData: Record<string, unknown> = {};
  if (data.name !== undefined) {
    updateData.name = data.name;
  }
  if (data.phone !== undefined) {
    updateData.phone = normalizePhoneE164(
      data.phone,
      await shopDialCode(prisma)
    );
  }
  if (data.email !== undefined) {
    updateData.email = data.email?.trim() || null;
  }
  if (data.taxId !== undefined) {
    updateData.taxId = data.taxId?.trim() || null;
  }
  if (data.address !== undefined) {
    updateData.address = data.address?.trim() || null;
  }
  if (data.notes !== undefined) {
    updateData.notes = data.notes?.trim() || null;
  }
  if (data.whatsappConsent !== undefined) {
    updateData.whatsappConsent = data.whatsappConsent;
    updateData.whatsappConsentAt = data.whatsappConsent ? new Date() : null;
  }

  if (Object.keys(updateData).length === 0) {
    return existing;
  }

  return await customerUpdate(prisma, id, updateData);
}

export async function list(
  prisma: PrismaClient,
  query: CustomerListQueryInput
) {
  const { consent, cursor, limit, search } = query;

  const where: Prisma.CustomerWhereInput = {};
  if (search) {
    const or: Prisma.CustomerWhereInput[] = [
      { name: { contains: search, mode: "insensitive" } },
      { phone: { contains: search, mode: "insensitive" } },
    ];
    const phoneMatch = await phoneMatchClause(prisma, search);
    if (phoneMatch) {
      or.push(phoneMatch);
    }
    where.OR = or;
  }
  // GDPR campaign/audit support: list only opted-in (or only opted-out)
  // customers. whatsappConsent defaults to false in the schema, so the
  // "false" filter naturally includes everyone who was never asked.
  if (consent !== undefined) {
    where.whatsappConsent = consent === "true";
  }
  if (cursor) {
    where.id = { lt: cursor };
  }

  const [customers, totalCount, consentGroups] = await Promise.all([
    customerFindMany(
      prisma,
      where,
      { _count: { select: { jobs: true } } },
      { id: "desc" },
      limit + 1
    ),
    cursor ? Promise.resolve(null) : customerCount(prisma, where),
    cursor ? Promise.resolve([]) : customerGroupByConsent(prisma),
  ]);

  let nextCursor: string | null = null;
  if (customers.length > limit) {
    customers.pop(); // probe record — detecta a página seguinte, não entra na resposta
    // Cursor = último registo INCLUÍDO — `id < cursor` é exclusivo, usar o
    // probe saltava um cliente por página.
    nextCursor = customers.at(-1)?.id ?? null;
  }

  // Global opt-in overview (unfiltered): powers the consent-rate card.
  const consentSummary = { optedIn: 0, optedOut: 0 };
  for (const group of Array.isArray(consentGroups) ? consentGroups : []) {
    if (group.whatsappConsent) {
      consentSummary.optedIn += group._count._all;
    } else {
      consentSummary.optedOut += group._count._all;
    }
  }

  return {
    consentSummary,
    customers: customers.map((row) =>
      omitCustomerFileFields(row as unknown as Record<string, unknown>)
    ),
    nextCursor,
    totalCount,
  };
}

export async function search(
  prisma: PrismaClient,
  query: CustomerSearchQueryInput
) {
  const { q, limit } = query;

  const or: Prisma.CustomerWhereInput[] = [
    { name: { contains: q, mode: "insensitive" } },
    { phone: { startsWith: q } },
  ];
  const phoneMatch = await phoneMatchClause(prisma, q);
  if (phoneMatch) {
    or.push(phoneMatch);
  }

  return await customerSearch(
    prisma,
    { OR: or },
    {
      _count: { select: { jobs: true } },
      email: true,
      id: true,
      name: true,
      phone: true,
      whatsappConsent: true,
    },
    limit,
    { name: "asc" }
  );
}

export async function getById(prisma: PrismaClient, id: string) {
  const customer = await findUniqueWithJobs(prisma, id);
  if (!customer) {
    return null;
  }
  const { jobs, ...customerInfo } = customer;
  return {
    ...customerInfo,
    jobs: jobs.map((j) => ({
      createdAt: j.createdAt.toISOString(),
      deviceModel: `${j.device.brand.name} ${j.device.model}`,
      estimatedCost: Number(j.estimatedCost),
      finalCost:
        j.repairs.reduce((sum, r) => sum + Number(r.price), 0) +
        j.partsUsed.reduce((sum, p) => sum + Number(p.totalCost), 0),
      id: j.id,
      jobCode: j.jobCode,
      reportedProblem: j.reportedProblem,
      status: j.status,
    })),
  };
}
