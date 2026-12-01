function stringValues(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return [];
}

interface UniqueViolationMeta {
  driverAdapterError?: {
    cause?: {
      constraint?:
        | string
        | {
            fields?: unknown;
            index?: unknown;
          };
    };
  };
  target?: unknown;
}

function uniqueViolationLocations(error: unknown): string[] {
  const meta = (error as { meta?: UniqueViolationMeta }).meta;
  const constraint = meta?.driverAdapterError?.cause?.constraint;
  const constraintFields =
    typeof constraint === "object" && constraint !== null
      ? [...stringValues(constraint.fields), ...stringValues(constraint.index)]
      : stringValues(constraint);
  return [...stringValues(meta?.target), ...constraintFields];
}

/** Prisma 7 com adapter pg nem sempre preenche meta.target; o índice violado
 * pode vir apenas em driverAdapterError.cause.constraint. Sem constraint,
 * qualquer P2002 conta; com constraint, aceita-se o campo ou o nome do índice. */
export function isUniqueViolation(
  error: unknown,
  constraint?: string
): boolean {
  if (
    typeof error !== "object" ||
    error === null ||
    !("code" in error) ||
    error.code !== "P2002"
  ) {
    return false;
  }
  if (!constraint) {
    return true;
  }
  const needle = constraint.toLowerCase();
  return uniqueViolationLocations(error).some((location) => {
    const candidate = location.toLowerCase();
    return candidate === needle || candidate.includes(needle);
  });
}
