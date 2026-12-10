import { describe, expect, it } from "vitest";
import {
  type ImportProfileId,
  importProfilesFor,
  resolveImportProfile,
} from "@/lib/import-profiles";
import type { ImportTableColumn } from "@/lib/import-table";

function columns(labels: string[]): ImportTableColumn[] {
  return labels.map((label, sourceIndex) => ({
    key: label.trim().toLowerCase().replace(/\s+/g, "_"),
    label,
    sourceIndex,
  }));
}

function profile(id: ImportProfileId, entity: "customers" | "parts") {
  const found = importProfilesFor(entity).find((item) => item.id === id);
  if (!found) {
    throw new Error(`missing profile ${id}`);
  }
  return found;
}

describe("import migration profiles", () => {
  it("offers the generic profile for every entity", () => {
    for (const entity of [
      "customers",
      "parts",
      "repairs",
      "jobs-open",
      "jobs-history",
    ] as const) {
      expect(importProfilesFor(entity).map((item) => item.id)).toContain(
        "generic"
      );
    }
  });

  it("resolves the documented Moloni customer columns", () => {
    const mapping = resolveImportProfile(
      profile("moloni-customers", "customers"),
      columns([
        "Número",
        "Nome",
        "Contribuinte",
        "Morada",
        "E-mail",
        "Telefone",
        "Observações",
      ])
    );
    expect(mapping).toEqual({
      name: "nome",
      phone: "telefone",
      email: "e-mail",
      taxId: "contribuinte",
      address: "morada",
      notes: "observações",
    });
  });

  it("resolves the documented Moloni article columns", () => {
    const mapping = resolveImportProfile(
      profile("moloni-parts", "parts"),
      columns([
        "Designação",
        "Referência",
        "Preço (s/iva)",
        "Categoria",
        "Stock",
        "Fornecedor",
      ])
    );
    expect(mapping).toEqual({
      externalRef: "referência",
      name: "designação",
      category: "categoria",
      price: "preço_(s/iva)",
      stock: "stock",
      supplier: "fornecedor",
    });
  });

  it("resolves only the documented Vendus product columns", () => {
    const mapping = resolveImportProfile(
      profile("vendus-parts", "parts"),
      columns([
        "Nome",
        "Categoria",
        "Marca",
        "Referência",
        "Código de Barras",
        "PVP",
        "Controlo de Stock",
      ])
    );
    expect(mapping).toEqual({
      externalRef: "referência",
      name: "nome",
      category: "categoria",
      price: "pvp",
    });
    expect(mapping.stock).toBeUndefined();
  });

  it("leaves undocumented or absent optional columns unmapped", () => {
    const mapping = resolveImportProfile(
      profile("moloni-customers", "customers"),
      columns(["Nome", "Website"])
    );
    expect(mapping).toEqual({ name: "nome" });
  });
});
