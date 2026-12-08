import type { Prisma } from "@generated/client";

/** Operational customer fields safe to reuse in job/invoice projections.
 * Address and free-text notes stay limited to the customer-file endpoint. */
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
