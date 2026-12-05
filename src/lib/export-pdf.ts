import type { JobRow } from "@/components/modules/jobs/jobs-shared";
import { openPdfBlob } from "@/lib/open-pdf";

type JobRowKey = keyof JobRow;

interface ColumnDef {
  key: JobRowKey;
  label: string;
}

interface ExportPdfOptions {
  columns: ColumnDef[];
  rows: JobRow[];
  title: string;
}

export async function exportJobsPdf({
  columns,
  rows,
  title,
}: ExportPdfOptions) {
  const { default: jsPDF } = await import("jspdf");
  const { default: autoTable } = await import("jspdf-autotable");

  const doc = new jsPDF();
  doc.setFontSize(16);
  doc.text(title, 14, 20);

  const body = rows.map((row) =>
    columns.map((col) => row[col.key]?.toString() ?? "")
  );

  autoTable(doc, {
    head: [columns.map((col) => col.label)],
    body,
    startY: 28,
    styles: { fontSize: 9 },
    headStyles: { fillColor: [33, 150, 243] },
  });

  return openPdfBlob(doc.output("blob"));
}
