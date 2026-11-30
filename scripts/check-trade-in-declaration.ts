import { renderTradeInDeclarationPdf } from "../server/services/trade-in-declaration.service.js";

const prisma = {
  shopSettings: {
    findUnique: async () => ({
      address: "Rua do portable, 1",
      phone: "210000000",
      shopName: "OficinaOS portable",
    }),
  },
} as never;

const pdf = await renderTradeInDeclarationPdf(
  prisma,
  {
    code: "RT-2026-0001",
    color: "Preto",
    condition: "GOOD",
    createdAt: new Date("2026-01-15T12:00:00Z"),
    customer: { name: "Cliente Exemplo" },
    deviceBrand: "Marca",
    deviceModel: "Modelo",
    imei: "350000000000001",
    purchasePrice: 100,
    sellerAddress: "Morada do vendedor",
    sellerIdNumber: "12345678",
    sellerIdType: "CC",
  },
  "pt"
);

if (!pdf.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
  throw new Error("declaração de retoma não produziu um PDF válido");
}
if (pdf.length < 1000) {
  throw new Error(`declaração de retoma demasiado pequena: ${pdf.length} bytes`);
}

console.log(`declaração de retoma PDF OK (${pdf.length} bytes)`);
