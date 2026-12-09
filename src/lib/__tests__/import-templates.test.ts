import {
  customerImportRowSchema,
  IMPORT_ENTITIES,
  jobImportRowSchema,
  partImportRowSchema,
  repairImportRowSchema,
} from "@shared/schemas/data-io.schema";
import { describe, expect, it } from "vitest";
import type { ZodTypeAny } from "zod";
import {
  mapRowsWithMapping,
  parseCsv,
  suggestColumnMapping,
} from "@/lib/import-table";
import {
  type ImportTemplateLanguage,
  importTemplateCsv,
  importTemplateFileName,
  importTemplateTable,
  importTemplateXlsxValues,
} from "@/lib/import-templates";

const LANGUAGES: ImportTemplateLanguage[] = ["pt", "es", "en"];

function normalize(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, "_");
}

function templateCanonicalRows(
  entity: (typeof IMPORT_ENTITIES)[number],
  language: ImportTemplateLanguage
): Record<string, unknown>[] {
  const table = importTemplateTable(entity, language);
  const columns = table.headers.map((label, sourceIndex) => ({
    key: normalize(label),
    label,
    sourceIndex,
  }));
  const rows = table.rows.map((cells) =>
    Object.fromEntries(
      columns.map((column, index) => [column.key, cells[index] ?? ""])
    )
  );
  const mapping = suggestColumnMapping(entity, columns);
  return mapRowsWithMapping(rows, mapping);
}

describe("import templates", () => {
  it.each(
    IMPORT_ENTITIES.flatMap((entity) =>
      LANGUAGES.map((language) => [entity, language] as const)
    )
  )("%s / %s has localized headers and two valid fictional rows", (entity, language) => {
    const table = importTemplateTable(entity, language);
    expect(table.rows).toHaveLength(2);
    expect(table.headers.length).toBe(table.fields.length);

    const columns = table.headers.map((label, sourceIndex) => ({
      key: normalize(label),
      label,
      sourceIndex,
    }));
    const mapping = suggestColumnMapping(entity, columns);
    for (const field of table.fields) {
      expect(mapping[field], `${entity}/${language}/${field}`).toBeTruthy();
    }

    let schema: ZodTypeAny = jobImportRowSchema;
    if (entity === "customers") {
      schema = customerImportRowSchema;
    } else if (entity === "parts") {
      schema = partImportRowSchema;
    } else if (entity === "repairs") {
      schema = repairImportRowSchema;
    }
    for (const row of templateCanonicalRows(entity, language)) {
      const parsed = schema.safeParse(row);
      expect(
        parsed.success,
        JSON.stringify(parsed.success ? {} : parsed.error.issues)
      ).toBe(true);
    }
  });

  it("CSV round-trips with semicolons and quoted commas", () => {
    const csv = importTemplateCsv("customers", "pt");
    const rows = parseCsv(csv);
    expect(rows[0]).toEqual(importTemplateTable("customers", "pt").headers);
    expect(rows).toHaveLength(3);
    expect(rows[1]?.[4]).toBe("Rua Fictícia 10, Lisboa");
  });

  it("prepares numeric template values as real XLSX numbers", () => {
    const rows = importTemplateXlsxValues("parts", "pt");
    expect(rows[0]?.[3]).toBe("Preço");
    expect(rows[1]?.[3]).toBe(129.9);
    expect(rows[1]?.[4]).toBe(8);
    expect(rows[1]?.[5]).toBe(2);
  });

  it("uses entity and language in the file name", () => {
    expect(importTemplateFileName("jobs-open", "en", "xlsx")).toBe(
      "oficinaos-open-repairs-modelo-en.xlsx"
    );
  });
});
