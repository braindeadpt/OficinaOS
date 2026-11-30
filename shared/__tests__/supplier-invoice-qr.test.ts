import { describe, expect, it } from "vitest";
import {
  parseSupplierInvoiceQr,
  SupplierInvoiceQrParseError,
  validateSupplierInvoiceHeader,
} from "../supplier-invoice-qr";

const CONTINENTE_AÇORES_MADEIRA =
  "A:123456789*B:999999990*C:PT*D:FT*E:N*F:20191231*G:FT AB2019/0035*H:CSDF7T5H-0035*I1:PT*I2:12000.00*I3:15000.00*I4:900.00*I5:50000.00*I6:6500.00*I7:80000.00*I8:18400.00*J1:PT-AC*J2:10000.00*J3:25000.56*J4:1000.02*J5:75000.00*J6:6750.00*J7:100000.00*J8:18000.00*K1:PT-MA*K2:5000.00*K3:12500.00*K4:625.00*K5:25000.00*K6:3000.00*K7:40000.00*K8:8800.00*L:100.00*M:25.00*N:64000.02*O:513600.58*P:100.00*Q:kLp0*R:9999*S:TB;PT00000000000000000000000;513500.58";

describe("parseSupplierInvoiceQr", () => {
  it("lê o exemplo da AT com Continente, Açores, Madeira, várias taxas e retenção", () => {
    const qr = parseSupplierInvoiceQr(CONTINENTE_AÇORES_MADEIRA);

    expect(qr).toMatchObject({
      atcud: "CSDF7T5H-0035",
      buyerTaxId: "999999990",
      certificateNumber: "9999",
      documentDate: "2019-12-31",
      documentNumber: "FT AB2019/0035",
      documentType: "FT",
      hash: "kLp0",
      issuerTaxId: "123456789",
      notSubjectAmount: 100,
      stampTax: 25,
      totalDocument: 513_600.58,
      totalTax: 64_000.02,
      withholdingTax: 100,
    });
    expect(qr.regions.map((region) => region.region)).toEqual([
      "PT",
      "PT-AC",
      "PT-MA",
    ]);
    expect(qr.vatRateTotals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          base: 12_000,
          rate: 0,
          region: "PT",
          tax: 0,
        }),
        expect.objectContaining({
          base: 15_000,
          rate: 6,
          region: "PT",
          tax: 900,
        }),
        expect.objectContaining({
          base: 50_000,
          rate: 13,
          region: "PT",
          tax: 6500,
        }),
        expect.objectContaining({
          base: 80_000,
          rate: 23,
          region: "PT",
          tax: 18_400,
        }),
        expect.objectContaining({
          base: 100_000,
          rate: 18,
          region: "PT-AC",
          tax: 18_000,
        }),
        expect.objectContaining({
          base: 40_000,
          rate: 22,
          region: "PT-MA",
          tax: 8800,
        }),
      ])
    );
  });

  it("lê o exemplo de fatura simplificada da AT", () => {
    const qr = parseSupplierInvoiceQr(
      "A:123456789*B:999999990*C:PT*D:FS*E:N*F:20190812*G:FS CDVF/12345*H:CDF7T5HD-12345*I1:PT*I7:0.65*I8:0.15*N:0.15*O:0.80*Q:YhGV*R:9999*S:NU;0.80"
    );
    expect(qr.documentType).toBe("FS");
    expect(qr.vatRateTotals).toEqual([
      expect.objectContaining({
        base: 0.65,
        rate: 23,
        region: "PT",
        tax: 0.15,
      }),
    ]);
  });

  it("mantém o espaço fiscal 0 em documentos sem imposto discriminado", () => {
    const qr = parseSupplierInvoiceQr(
      "A:500000000*B:123456789*C:PT*D:GT*E:N*F:20190720*G:GT G234CB/50987*H:GTVX4Y8B-50987*I1:0*N:0.00*O:0.00*Q:5uIg*R:9999"
    );
    expect(qr.regions[0]?.region).toBe("0");
  });

  it("infere uma taxa estrangeira a partir da base e do imposto", () => {
    const qr = parseSupplierInvoiceQr(
      "A:123456789*B:4443332215*C:FR*D:FT*E:N*F:20190526*G:ABC BNH/4561*H:DK5ZJ2HN-4561*I1:FR*I7:100.00*I8:20.00*N:20.00*O:120.00*Q:YJRE*R:9999"
    );
    expect(qr.vatRateTotals[0]).toMatchObject({
      base: 100,
      rate: 20,
      region: "FR",
      tax: 20,
    });
  });

  it("usa a taxa normal dos Açores conforme a data da fatura", () => {
    const before = parseSupplierInvoiceQr(
      "A:123456789*B:999999990*C:PT*D:FT*E:N*F:20210630*G:FT AC/1*H:ABC-1*I1:PT-AC*I7:100.00*I8:18.00*N:18.00*O:118.00*Q:abcd*R:9999"
    );
    const after = parseSupplierInvoiceQr(
      "A:123456789*B:999999990*C:PT*D:FT*E:N*F:20210701*G:FT AC/2*H:ABC-2*I1:PT-AC*I7:100.00*I8:16.00*N:16.00*O:116.00*Q:abcd*R:9999"
    );
    expect(before.vatRateTotals[0]?.rate).toBe(18);
    expect(after.vatRateTotals[0]?.rate).toBe(16);
  });

  it("preserva a taxa histórica quando uma NC posterior corrige uma fatura anterior", () => {
    const qr = parseSupplierInvoiceQr(
      "A:123456789*B:999999990*C:PT*D:NC*E:N*F:20210702*G:NC AC/1*H:ABC-5*I1:PT-AC*I7:100.00*I8:18.00*N:18.00*O:118.00*Q:abcd*R:9999"
    );
    expect(qr.vatRateTotals[0]?.rate).toBe(18);

    const rounded = parseSupplierInvoiceQr(
      "A:123456789*B:999999990*C:PT*D:NC*E:N*F:20210702*G:NC AC/2*H:ABC-6*I1:PT-AC*I7:1.03*I8:0.19*N:0.19*O:1.22*Q:abcd*R:9999"
    );
    expect(rounded.vatRateTotals[0]?.rate).toBe(18);

    const ambiguous = parseSupplierInvoiceQr(
      "A:123456789*B:999999990*C:PT*D:NC*E:N*F:20210702*G:NC AC/3*H:ABC-7*I1:PT-AC*I7:1.00*I8:0.17*N:0.17*O:1.17*Q:abcd*R:9999"
    );
    expect(ambiguous.vatRateTotals[0]?.rate).toBe(16);
  });

  it("usa a taxa reduzida da Madeira conforme a data da fatura", () => {
    const before = parseSupplierInvoiceQr(
      "A:123456789*B:999999990*C:PT*D:FT*E:N*F:20240930*G:FT MA/1*H:ABC-3*I1:PT-MA*I3:100.00*I4:5.00*N:5.00*O:105.00*Q:abcd*R:9999"
    );
    const after = parseSupplierInvoiceQr(
      "A:123456789*B:999999990*C:PT*D:FT*E:N*F:20241001*G:FT MA/2*H:ABC-4*I1:PT-MA*I3:100.00*I4:4.00*N:4.00*O:104.00*Q:abcd*R:9999"
    );
    expect(before.vatRateTotals[0]?.rate).toBe(5);
    expect(after.vatRateTotals[0]?.rate).toBe(4);
  });

  it("rejeita uma string sem os campos obrigatórios", () => {
    expect(() => parseSupplierInvoiceQr("A:1*B:2")).toThrow(
      SupplierInvoiceQrParseError
    );
  });
});

describe("validateSupplierInvoiceHeader", () => {
  const base = { buyerTaxId: "512345678", documentType: "FT", status: "N" };

  it("avisa quando o NIF do adquirente não é o da loja", () => {
    expect(validateSupplierInvoiceHeader(base, "512345679").warnings).toEqual([
      "buyer_tax_id_mismatch",
    ]);
  });

  it("não avisa quando o NIF do adquirente é o da loja", () => {
    expect(validateSupplierInvoiceHeader(base, "512345678").warnings).toEqual(
      []
    );
  });

  it("não avisa quando o NIF do adquirente ainda não foi preenchido manualmente", () => {
    expect(
      validateSupplierInvoiceHeader({ ...base, buyerTaxId: "" }, "512345678")
        .warnings
    ).toEqual([]);
  });

  it("recusa documentos anulados", () => {
    expect(
      validateSupplierInvoiceHeader({ ...base, status: "A" }, "512345678")
        .errors
    ).toContain("cancelled_document");
  });

  it("aceita FT, FR, FS e NC e recusa os restantes tipos", () => {
    for (const documentType of ["FT", "FR", "FS", "NC"]) {
      expect(
        validateSupplierInvoiceHeader({ ...base, documentType }, "512345678")
          .errors
      ).toEqual([]);
    }
    expect(
      validateSupplierInvoiceHeader(
        { ...base, documentType: "GT" },
        "512345678"
      ).errors
    ).toContain("unsupported_document_type");
  });
});
