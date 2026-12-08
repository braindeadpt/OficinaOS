import type { Prisma } from "@generated/client";

/** Operational customer fields safe to reuse in internal job/invoice
 * projections. Address and free-text notes are added only by customerJobSelect
 * and must be projected out at the API boundary for roles without personal
 * data access. */
export const customerOperationalSelect = {
  createdAt: true,
  email: true,
  id: true,
  invoicingClientCode: true,
  lastRemarketingAt: true,
  name: true,
  phone: true,
  taxId: true,
  updatedAt: true,
  whatsappConsent: true,
  whatsappConsentAt: true,
} satisfies Prisma.CustomerSelect;

/** Customer projection used by job API payloads. Routes must still project
 * it through projectCustomerRelation because not every staff role may see
 * the personal fields. */
export const customerJobSelect = {
  ...customerOperationalSelect,
  address: true,
  notes: true,
} satisfies Prisma.CustomerSelect;
