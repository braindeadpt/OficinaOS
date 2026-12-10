import type { ImportEntity } from "@shared/schemas/data-io.schema";
import {
  type ColumnMapping,
  type ImportTableColumn,
  suggestColumnMapping,
} from "@/lib/import-table";

export type ImportProfileId =
  | "generic"
  | "moloni-customers"
  | "moloni-parts"
  | "vendus-parts";

export const IMPORT_PROFILE_LABEL_KEYS: Record<ImportProfileId, string> = {
  generic: "data_io.profile_generic",
  "moloni-customers": "data_io.profile_moloni_customers",
  "moloni-parts": "data_io.profile_moloni_parts",
  "vendus-parts": "data_io.profile_vendus_parts",
};

export interface ImportProfile {
  entity: ImportEntity;
  /** Canonical field → documented source-header candidates, already normalized. */
  fields: Record<string, string[]>;
  id: ImportProfileId;
}

/**
 * Built-in migration profiles. They intentionally contain only columns whose
 * names are published in the source program documentation; extra columns are
 * ignored and absent optional columns simply stay unmapped.
 */
const PROFILES: ImportProfile[] = [
  { entity: "customers", fields: {}, id: "generic" },
  {
    entity: "customers",
    fields: {
      name: ["nome"],
      phone: ["telefone"],
      email: ["e-mail"],
      taxId: ["contribuinte"],
      address: ["morada"],
      notes: ["observações"],
    },
    id: "moloni-customers",
  },
  {
    entity: "parts",
    fields: {
      externalRef: ["referência"],
      name: ["designação", "título"],
      category: ["categoria"],
      price: ["preço_(s/iva)", "preço"],
      stock: ["stock"],
      supplier: ["fornecedor"],
    },
    id: "moloni-parts",
  },
  {
    entity: "parts",
    fields: {
      externalRef: ["referência"],
      name: ["nome"],
      category: ["categoria"],
      price: ["pvp"],
    },
    id: "vendus-parts",
  },
];

export function importProfilesFor(entity: ImportEntity): ImportProfile[] {
  return PROFILES.filter(
    (profile) => profile.id === "generic" || profile.entity === entity
  ).map((profile) =>
    profile.id === "generic" ? { ...profile, entity } : profile
  );
}

function normalizedLabel(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, "_");
}

/**
 * Resolves a source profile against the columns that really exist in the
 * uploaded file. `generic` is the existing alias-based suggestion; source
 * profiles are deliberately strict and do not invent undocumented columns.
 */
export function resolveImportProfile(
  profile: ImportProfile,
  columns: ImportTableColumn[]
): ColumnMapping {
  if (profile.id === "generic") {
    return suggestColumnMapping(profile.entity, columns);
  }
  const mapping: ColumnMapping = {};
  for (const [canonical, candidates] of Object.entries(profile.fields)) {
    for (const candidate of candidates) {
      const column = columns.find(
        (item) =>
          item.key === candidate || normalizedLabel(item.label) === candidate
      );
      if (column) {
        mapping[canonical] = column.key;
        break;
      }
    }
  }
  return mapping;
}
