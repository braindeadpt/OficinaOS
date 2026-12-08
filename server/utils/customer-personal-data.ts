import type { FastifyRequest } from "fastify";
import { getRole } from "./request.js";

/** Morada e notas livres do cliente seguem a mesma regra dos dados pessoais
 * das retomas: OWNER e FRONT_DESK veem; perfis operacionais sem essa
 * permissão recebem o cliente sem os dois campos. */
export async function canViewCustomerPersonalData(
  req: FastifyRequest
): Promise<boolean> {
  if (!req.user) {
    return false;
  }
  const result = await req.server.auth.api.userHasPermission({
    body: {
      role: getRole(req),
      permissions: { tradeins: ["viewPersonal"] },
    },
  });
  return result.success === true;
}

export function omitCustomerPersonalData<T>(customer: T): T {
  if (!customer || typeof customer !== "object") {
    return customer;
  }
  const {
    address: _address,
    notes: _notes,
    ...rest
  } = customer as Record<string, unknown>;
  return rest as T;
}

export function projectCustomerPersonalData<T>(
  customer: T,
  allowed: boolean
): T {
  return allowed ? customer : omitCustomerPersonalData(customer);
}

export function projectCustomerRelation<T>(value: T, allowed: boolean): T {
  if (allowed || !value || typeof value !== "object") {
    return value;
  }
  const customer = (value as { customer?: unknown }).customer;
  if (!customer || typeof customer !== "object") {
    return value;
  }
  return {
    ...(value as Record<string, unknown>),
    customer: omitCustomerPersonalData(customer),
  } as T;
}
