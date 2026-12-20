// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  initReactI18next: { init: () => undefined, type: "3rdParty" },
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

// The modal fetches the supplier list for the link select.
vi.mock("@/lib/api", () => ({
  default: { get: vi.fn(async () => ({ data: { data: [] } })) },
}));

import { ShopCurrencyProvider } from "@/hooks/use-format-currency";
import AddPartModal from "../add-part-modal";

const CURRENCY_SYMBOL_CASES: [string, RegExp][] = [
  ["GBP", /£/],
  // "US$" in pt-PT, "$" in en — both contain "$"
  ["USD", /\$/],
  ["EUR", /€/],
];

describe("AddPartModal", () => {
  it("sends the opening stock and reorder level on create", () => {
    const onSubmit = vi.fn();
    render(<AddPartModal onClose={vi.fn()} onSubmit={onSubmit} />);

    fireEvent.change(screen.getByLabelText("add_part_modal.part_name"), {
      target: { value: "Ecrã iPhone 11" },
    });
    fireEvent.change(screen.getByLabelText("add_part_modal.category"), {
      target: { value: "SCREEN" },
    });
    fireEvent.change(screen.getByLabelText("add_part_modal.default_price"), {
      target: { value: "34.9" },
    });
    fireEvent.change(screen.getByLabelText("add_part_modal.initial_stock"), {
      target: { value: "5" },
    });
    fireEvent.change(screen.getByLabelText("add_part_modal.reorder_level"), {
      target: { value: "2" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "add_part_modal.add_part" })
    );

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPrice: 34.9,
        reorderLevel: 2,
        stockQuantity: 5,
      })
    );
  });

  it("offers a counted stock field when editing and sends expectedStock", () => {
    const onSubmit = vi.fn();
    render(
      <AddPartModal
        editingPart={
          {
            category: "SCREEN",
            code: "SCR-1",
            costPrice: null,
            defaultPrice: 10,
            id: "p1",
            isActive: true,
            listedOnline: false,
            name: "X",
            reorderLevel: 1,
            stockQuantity: 3,
            supplier: null,
            supplierId: null,
          } as never
        }
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    );
    expect(screen.getByLabelText("add_part_modal.counted_stock")).toHaveValue(
      "3"
    );
    fireEvent.change(screen.getByLabelText("add_part_modal.counted_stock"), {
      target: { value: "4" },
    });
    fireEvent.click(screen.getByRole("button", { name: "save" }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedStock: 3,
        stockQuantity: 4,
      })
    );
  });
  it.each(
    CURRENCY_SYMBOL_CASES
  )("shows the %s currency symbol next to the price, not hardcoded euros", (currency, symbol) => {
    render(
      <ShopCurrencyProvider currency={currency as string}>
        <AddPartModal onClose={vi.fn()} onSubmit={vi.fn()} />
      </ShopCurrencyProvider>
    );
    // Regression for the intake mismatch: the label used to be a
    // hardcoded t("currency_eur") while the signature seal recorded
    // the shop's real currency.
    expect(screen.getByText(symbol)).toBeInTheDocument();
  });
});
