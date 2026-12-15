import { describe, expect, it } from "vitest";
import {
  extractInvoicingConfigStaleFields,
  invoicingConfigStaleMessage,
} from "../invoicing-config-stale";

const keyOnly = (key: string) => key;

describe("invoicing config stale helpers", () => {
  it("extracts only the closed field list from flattened API errors", () => {
    expect(
      extractInvoicingConfigStaleFields({
        code: "INVOICING_CONFIG_STALE",
        details: { fields: ["documentSet", "paymentMethod", "tax"] },
      })
    ).toEqual(["documentSet", "paymentMethod", "tax"]);
  });

  it("accepts the nested axios shape as fallback", () => {
    expect(
      extractInvoicingConfigStaleFields({
        response: {
          data: {
            code: "INVOICING_CONFIG_STALE",
            details: { fields: [{ field: "tax" }] },
          },
        },
      })
    ).toEqual(["tax"]);
  });

  it.each([
    [{ code: "INVOICING_PROVIDER_FAILED", details: { fields: ["tax"] } }],
    [
      {
        code: "INVOICING_CONFIG_STALE",
        details: { fields: ["tax", "raw-provider-field"] },
      },
    ],
    [{ code: "INVOICING_CONFIG_STALE", details: { fields: "tax" } }],
  ])("fails closed for malformed or wrong errors %#", (err) => {
    expect(extractInvoicingConfigStaleFields(err)).toEqual([]);
  });

  it("composes one message per stale field without provider text", () => {
    expect(invoicingConfigStaleMessage(["documentSet", "tax"], keyOnly)).toBe(
      "invoicing.config_stale_title invoicing.config_stale_document_set invoicing.config_stale_tax invoicing.config_stale_retry"
    );
  });
});
