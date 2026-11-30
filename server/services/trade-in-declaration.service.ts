import type { PrismaClient } from "@generated/client";
import { jsPDF } from "jspdf";

const STRINGS: Record<
  string,
  {
    address: string;
    brand: string;
    color: string;
    condition: string;
    conditions: Record<string, string>;
    customer: string;
    date: string;
    declaration: string;
    device: string;
    documentNo: string;
    imei: string;
    model: string;
    price: string;
    serial: string;
    seller: string;
    sellerSignature: string;
    shop: string;
    state: string;
    title: string;
  }
> = {
  en: {
    address: "Address",
    brand: "Brand",
    color: "Colour",
    condition: "Condition",
    conditions: {
      EXCELLENT: "Excellent",
      FAIR: "Fair",
      GOOD: "Good",
      POOR: "Poor",
    },
    customer: "Customer",
    date: "Date",
    declaration:
      "The seller declares that the device described above is their property, is free of liens or encumbrances, and sells it to the shop for the stated price.",
    device: "Device",
    documentNo: "ID document no.",
    imei: "IMEI",
    model: "Model",
    price: "Purchase price",
    serial: "Serial number",
    seller: "Seller",
    sellerSignature: "Seller signature",
    shop: "Shop",
    state: "State",
    title: "Purchase declaration — used device",
  },
  es: {
    address: "Dirección",
    brand: "Marca",
    color: "Color",
    condition: "Estado",
    conditions: {
      EXCELLENT: "Excelente",
      FAIR: "Aceptable",
      GOOD: "Bueno",
      POOR: "Deficiente",
    },
    customer: "Cliente",
    date: "Fecha",
    declaration:
      "El vendedor declara que el dispositivo descrito es de su propiedad, está libre de cargas o gravámenes y lo vende a la tienda por el precio indicado.",
    device: "Dispositivo",
    documentNo: "N.º documento de identidad",
    imei: "IMEI",
    model: "Modelo",
    price: "Precio de compra",
    serial: "Número de serie",
    seller: "Vendedor",
    sellerSignature: "Firma del vendedor",
    shop: "Tienda",
    state: "Estado",
    title: "Declaración de compra — dispositivo usado",
  },
  fr: {
    address: "Adresse",
    brand: "Marque",
    color: "Couleur",
    condition: "État",
    conditions: {
      EXCELLENT: "Excellent",
      FAIR: "Correct",
      GOOD: "Bon",
      POOR: "Mauvais",
    },
    customer: "Client",
    date: "Date",
    declaration:
      "Le vendeur déclare que l'appareil décrit ci-dessus lui appartient, qu'il est libre de toute charge ou sûreté et qu'il le vend au magasin au prix indiqué.",
    device: "Appareil",
    documentNo: "N.º du document d'identité",
    imei: "IMEI",
    model: "Modèle",
    price: "Prix d'achat",
    serial: "Numéro de série",
    seller: "Vendeur",
    sellerSignature: "Signature du vendeur",
    shop: "Magasin",
    state: "État",
    title: "Déclaration d'achat — appareil d'occasion",
  },
  pt: {
    address: "Morada",
    brand: "Marca",
    color: "Cor",
    condition: "Estado",
    conditions: {
      EXCELLENT: "Excelente",
      FAIR: "Razoável",
      GOOD: "Bom",
      POOR: "Mau",
    },
    customer: "Cliente",
    date: "Data",
    declaration:
      "O vendedor declara que o equipamento descrito é da sua propriedade, está livre de ónus ou encargos e vende-o à loja pelo preço indicado.",
    device: "Equipamento",
    documentNo: "N.º do documento de identificação",
    imei: "IMEI",
    model: "Modelo",
    price: "Preço de compra",
    serial: "Número de série",
    seller: "Vendedor",
    sellerSignature: "Assinatura do vendedor",
    shop: "Loja",
    state: "Estado",
    title: "Declaração de compra — equipamento usado",
  },
};

interface TradeInDeclarationData {
  code: string;
  color: string | null;
  condition: string;
  createdAt: Date;
  customer?: { name: string } | null;
  deviceBrand: string;
  deviceModel: string;
  imei: string | null;
  purchasePrice: unknown;
  sellerAddress: string | null;
  sellerIdNumber: string;
  sellerIdType: string;
}

function money(value: unknown): string {
  const n = typeof value === "number" ? value : Number(value ?? 0);
  return `${n.toFixed(2)} EUR`;
}

function field(
  doc: jsPDF,
  label: string,
  value: string,
  x: number,
  y: number
): void {
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  doc.text(label, x, y);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(11);
  doc.text(doc.splitTextToSize(value || "—", 82), x, y + 5);
}

export async function renderTradeInDeclarationPdf(
  prisma: PrismaClient,
  tradeIn: TradeInDeclarationData,
  locale = "pt"
): Promise<Buffer> {
  const s = STRINGS[locale] ?? STRINGS.pt;
  const settings = await prisma.shopSettings.findUnique({
    where: { id: "default" },
  });
  const doc = new jsPDF({ format: "a4", unit: "mm" });
  const date = tradeIn.createdAt.toLocaleDateString(
    locale === "pt" ? "pt-PT" : `${locale}-${locale.toUpperCase()}`
  );

  doc.setFont("helvetica", "bold");
  doc.setFontSize(17);
  doc.text(s.title, 15, 17);
  doc.setFontSize(10);
  doc.text(tradeIn.code, 160, 17);

  doc.setFontSize(12);
  doc.text(s.shop, 15, 30);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  const shopLines = [
    settings?.shopName || "OficinaOS",
    settings?.address || "",
    settings?.phone || "",
  ].filter(Boolean);
  doc.text(shopLines.join("\n"), 15, 36);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.text(s.seller, 15, 62);
  field(doc, s.customer, tradeIn.customer?.name || "—", 15, 68);
  field(doc, s.address, tradeIn.sellerAddress || "—", 105, 68);
  field(
    doc,
    s.documentNo,
    `${tradeIn.sellerIdType} ${tradeIn.sellerIdNumber}`,
    15,
    86
  );
  field(doc, s.date, date, 105, 86);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.text(s.device, 15, 110);
  field(doc, s.brand, tradeIn.deviceBrand, 15, 116);
  field(doc, s.model, tradeIn.deviceModel, 105, 116);
  field(doc, s.color, tradeIn.color || "—", 15, 134);
  field(doc, s.imei, tradeIn.imei || "—", 105, 134);
  field(
    doc,
    s.condition,
    s.conditions[tradeIn.condition] ?? tradeIn.condition,
    15,
    152
  );
  field(doc, s.price, money(tradeIn.purchasePrice), 105, 152);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  const declaration = doc.splitTextToSize(s.declaration, 180);
  doc.text(declaration, 15, 178);

  doc.setDrawColor(0);
  doc.line(15, 245, 105, 245);
  doc.setFontSize(9);
  doc.text(s.sellerSignature, 15, 251);

  return Buffer.from(doc.output("arraybuffer"));
}
