import type { ImportEntity } from "@shared/schemas/data-io.schema";
import { parsePtNumber } from "@/lib/import-table";

export type ImportTemplateLanguage = "pt" | "es" | "en";

type TemplateValue = string;

interface ImportTemplateDefinition {
  fields: string[];
  headers: Record<ImportTemplateLanguage, Record<string, string>>;
  rows: Record<string, TemplateValue>[];
  slugs: Record<ImportTemplateLanguage, string>;
}

const CUSTOMER_ROWS: Record<string, TemplateValue>[] = [
  {
    name: "Ana Exemplo",
    phone: "960000001",
    email: "ana.exemplo@example.com",
    taxId: "123456789",
    address: "Rua Fictícia 10, Lisboa",
    notes: "Cliente fictício do modelo",
  },
  {
    name: "Carlos Modelo",
    phone: "960000002",
    email: "carlos.modelo@example.com",
    taxId: "12345678Z",
    address: "Calle Inventada 20, Madrid",
    notes: "Segundo exemplo fictício",
  },
];

const PART_ROWS: Record<string, TemplateValue>[] = [
  {
    externalRef: "P001",
    name: "Ecrã fictício X",
    category: "SCREEN",
    price: "129,90",
    stock: "8",
    reorderLevel: "2",
    supplier: "Fornecedor Exemplo",
    active: "true",
  },
  {
    externalRef: "P002",
    name: "Bateria fictícia Y",
    category: "BATTERY",
    price: "49,90",
    stock: "12",
    reorderLevel: "5",
    supplier: "Fornecedor Modelo",
    active: "true",
  },
];

const REPAIR_ROWS: Record<string, TemplateValue>[] = [
  {
    name: "Troca de ecrã fictícia",
    category: "HARDWARE",
    price: "79,90",
    warrantyDays: "365",
    active: "true",
  },
  {
    name: "Diagnóstico fictício",
    category: "DIAGNOSTIC",
    price: "19,90",
    warrantyDays: "0",
    active: "true",
  },
];

const OPEN_JOB_ROWS: Record<string, TemplateValue>[] = [
  {
    jobCode: "JO0001",
    externalRef: "EXT-001",
    customerName: "Ana Exemplo",
    customerPhone: "960000001",
    customerEmail: "ana.exemplo@example.com",
    customerTaxId: "123456789",
    deviceBrand: "Marca Fictícia",
    deviceModel: "Modelo X",
    problem: "Ecrã partido fictício",
    status: "IN_REPAIR",
    createdAt: "01/12/2025",
    deliveredAt: "",
  },
  {
    jobCode: "JO0002",
    externalRef: "EXT-002",
    customerName: "Carlos Modelo",
    customerPhone: "960000002",
    customerEmail: "carlos.modelo@example.com",
    customerTaxId: "12345678Z",
    deviceBrand: "Marca Exemplo",
    deviceModel: "Modelo Y",
    problem: "Bateria gasta fictícia",
    status: "WAITING_FOR_PARTS",
    createdAt: "02/12/2025",
    deliveredAt: "",
  },
];

const HISTORY_JOB_ROWS: Record<string, TemplateValue>[] = [
  {
    jobCode: "JH0001",
    externalRef: "EXT-101",
    customerName: "Ana Exemplo",
    customerPhone: "960000001",
    customerEmail: "ana.exemplo@example.com",
    customerTaxId: "123456789",
    deviceBrand: "Marca Fictícia",
    deviceModel: "Modelo X",
    problem: "Ecrã substituído fictício",
    status: "DELIVERED",
    createdAt: "10/11/2025",
    deliveredAt: "12/11/2025",
  },
  {
    jobCode: "JH0002",
    externalRef: "EXT-102",
    customerName: "Carlos Modelo",
    customerPhone: "960000002",
    customerEmail: "carlos.modelo@example.com",
    customerTaxId: "12345678Z",
    deviceBrand: "Marca Exemplo",
    deviceModel: "Modelo Y",
    problem: "Diagnóstico fictício",
    status: "CANCELLED",
    createdAt: "15/11/2025",
    deliveredAt: "16/11/2025",
  },
];

const CUSTOMER_HEADERS: Record<
  ImportTemplateLanguage,
  Record<string, string>
> = {
  pt: {
    name: "Nome",
    phone: "Telefone",
    email: "Email",
    taxId: "NIF",
    address: "Morada",
    notes: "Notas",
  },
  es: {
    name: "Nombre",
    phone: "Teléfono",
    email: "Email",
    taxId: "NIF",
    address: "Dirección",
    notes: "Notas",
  },
  en: {
    name: "Name",
    phone: "Phone",
    email: "Email",
    taxId: "Tax ID",
    address: "Address",
    notes: "Notes",
  },
};

const PART_HEADERS: Record<ImportTemplateLanguage, Record<string, string>> = {
  pt: {
    externalRef: "Referência",
    name: "Nome",
    category: "Categoria",
    price: "Preço",
    stock: "Stock",
    reorderLevel: "Stock mínimo",
    supplier: "Fornecedor",
    active: "Ativo",
  },
  es: {
    externalRef: "Referencia",
    name: "Nombre",
    category: "Categoría",
    price: "Precio",
    stock: "Stock",
    reorderLevel: "Stock mínimo",
    supplier: "Proveedor",
    active: "Activo",
  },
  en: {
    externalRef: "External ref",
    name: "Name",
    category: "Category",
    price: "Price",
    stock: "Stock",
    reorderLevel: "Reorder level",
    supplier: "Supplier",
    active: "Active",
  },
};

const REPAIR_HEADERS: Record<ImportTemplateLanguage, Record<string, string>> = {
  pt: {
    name: "Nome",
    category: "Categoria",
    price: "Preço",
    warrantyDays: "Garantia dias",
    active: "Ativo",
  },
  es: {
    name: "Nombre",
    category: "Categoría",
    price: "Precio",
    warrantyDays: "Garantía días",
    active: "Activo",
  },
  en: {
    name: "Name",
    category: "Category",
    price: "Price",
    warrantyDays: "Warranty days",
    active: "Active",
  },
};

const JOB_HEADERS: Record<ImportTemplateLanguage, Record<string, string>> = {
  pt: {
    jobCode: "Código",
    externalRef: "Referência",
    customerName: "Cliente",
    customerPhone: "Telefone",
    customerEmail: "Email",
    customerTaxId: "NIF cliente",
    deviceBrand: "Marca",
    deviceModel: "Modelo",
    problem: "Problema",
    status: "Estado",
    createdAt: "Data entrada",
    deliveredAt: "Data entrega",
  },
  es: {
    jobCode: "Código",
    externalRef: "Referencia",
    customerName: "Cliente",
    customerPhone: "Teléfono",
    customerEmail: "Email",
    customerTaxId: "NIF cliente",
    deviceBrand: "Marca",
    deviceModel: "Modelo",
    problem: "Problema",
    status: "Estado",
    createdAt: "Fecha entrada",
    deliveredAt: "Fecha entrega",
  },
  en: {
    jobCode: "Job code",
    externalRef: "External ref",
    customerName: "Customer name",
    customerPhone: "Phone",
    customerEmail: "Email",
    customerTaxId: "Customer tax ID",
    deviceBrand: "Brand",
    deviceModel: "Model",
    problem: "Problem",
    status: "Status",
    createdAt: "Created at",
    deliveredAt: "Delivered at",
  },
};

const CUSTOMER_FIELDS = ["name", "phone", "email", "taxId", "address", "notes"];
const PART_FIELDS = [
  "externalRef",
  "name",
  "category",
  "price",
  "stock",
  "reorderLevel",
  "supplier",
  "active",
];
const REPAIR_FIELDS = ["name", "category", "price", "warrantyDays", "active"];
const JOB_FIELDS = [
  "jobCode",
  "externalRef",
  "customerName",
  "customerPhone",
  "customerEmail",
  "customerTaxId",
  "deviceBrand",
  "deviceModel",
  "problem",
  "status",
  "createdAt",
  "deliveredAt",
];

const TEMPLATES: Record<ImportEntity, ImportTemplateDefinition> = {
  customers: {
    fields: CUSTOMER_FIELDS,
    headers: CUSTOMER_HEADERS,
    rows: CUSTOMER_ROWS,
    slugs: { pt: "clientes", es: "clientes", en: "customers" },
  },
  parts: {
    fields: PART_FIELDS,
    headers: PART_HEADERS,
    rows: PART_ROWS,
    slugs: { pt: "artigos", es: "articulos", en: "parts" },
  },
  repairs: {
    fields: REPAIR_FIELDS,
    headers: REPAIR_HEADERS,
    rows: REPAIR_ROWS,
    slugs: { pt: "servicos", es: "servicios", en: "services" },
  },
  "jobs-open": {
    fields: JOB_FIELDS,
    headers: JOB_HEADERS,
    rows: OPEN_JOB_ROWS,
    slugs: {
      pt: "reparacoes-abertas",
      es: "reparaciones-abiertas",
      en: "open-repairs",
    },
  },
  "jobs-history": {
    fields: JOB_FIELDS,
    headers: JOB_HEADERS,
    rows: HISTORY_JOB_ROWS,
    slugs: {
      pt: "historico-reparacoes",
      es: "historial-reparaciones",
      en: "repair-history",
    },
  },
};

const XLSX_NUMERIC_FIELDS = new Set([
  "price",
  "stock",
  "reorderLevel",
  "warrantyDays",
]);

/** Values prepared for Excel: numeric catalogue fields become real numbers. */
export function importTemplateXlsxValues(
  entity: ImportEntity,
  language: ImportTemplateLanguage
): (string | number)[][] {
  const table = importTemplateTable(entity, language);
  return [table.headers, ...table.rows].map((row, rowIndex) =>
    row.map((value, colIndex) => {
      const field = table.fields[colIndex] ?? "";
      if (rowIndex > 0 && XLSX_NUMERIC_FIELDS.has(field) && value !== "") {
        const parsed = parsePtNumber(value);
        if (parsed !== null) {
          return parsed;
        }
      }
      return value;
    })
  );
}

export interface ImportTemplateTable {
  fields: string[];
  headers: string[];
  rows: string[][];
}

export function importTemplateTable(
  entity: ImportEntity,
  language: ImportTemplateLanguage
): ImportTemplateTable {
  const definition = TEMPLATES[entity];
  const headers = definition.fields.map(
    (field) => definition.headers[language][field] ?? field
  );
  return {
    fields: definition.fields,
    headers,
    rows: definition.rows.map((row) =>
      definition.fields.map((field) => row[field] ?? "")
    ),
  };
}

const CSV_CELL_NEEDS_QUOTES = /[";\r\n]/;

function csvCell(value: string): string {
  return CSV_CELL_NEEDS_QUOTES.test(value)
    ? `"${value.replace(/"/g, '""')}"`
    : value;
}

/** UTF-8 BOM + semicolons: opens correctly in Portuguese Excel. */
export function importTemplateCsv(
  entity: ImportEntity,
  language: ImportTemplateLanguage
): string {
  const table = importTemplateTable(entity, language);
  const lines = [table.headers, ...table.rows].map((row) =>
    row.map(csvCell).join(";")
  );
  return `﻿${lines.join("\r\n")}`;
}

export function importTemplateFileName(
  entity: ImportEntity,
  language: ImportTemplateLanguage,
  extension: "csv" | "xlsx"
): string {
  return `oficinaos-${TEMPLATES[entity].slugs[language]}-modelo-${language}.${extension}`;
}
