// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TradeIn } from "@/lib/api-trade-ins";

const mocks = vi.hoisted(() => ({
  updateTradeIn: vi.fn(),
}));

vi.mock("@/lib/api-trade-ins", () => ({
  updateTradeIn: (...args: unknown[]) => mocks.updateTradeIn(...args),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn() },
}));

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string) =>
      ({
        cancel: "Cancelar",
        save: "Guardar",
        saving: "A guardar",
        "tradeins.edit_resale_price": "Editar preço de revenda",
        "tradeins.resale_price_updated": "Preço de revenda atualizado",
      })[key] ?? key,
  }),
}));

import TradeInResalePriceModal from "../trade-in-resale-price-modal";

const RET_A_RE = /RET-A/;
const RET_B_RE = /RET-B/;

function tradeIn(id: string, code: string): TradeIn {
  return {
    code,
    deviceBrand: "Apple",
    deviceModel: "iPhone 12",
    id,
    resalePrice: "220.00",
  } as TradeIn;
}

function Harness() {
  const [current, setCurrent] = useState<{
    editorSession: number;
    tradeIn: TradeIn;
  } | null>(null);
  const editorSeq = useRef(0);
  return (
    <>
      <button
        onClick={() =>
          setCurrent({
            editorSession: ++editorSeq.current,
            tradeIn: tradeIn("ti-a", "RET-A"),
          })
        }
        type="button"
      >
        Abrir A
      </button>
      <button
        onClick={() =>
          setCurrent({
            editorSession: ++editorSeq.current,
            tradeIn: tradeIn("ti-b", "RET-B"),
          })
        }
        type="button"
      >
        Abrir B
      </button>
      {current && (
        <TradeInResalePriceModal
          editorSession={current.editorSession}
          onClose={(tradeInId, editorSession) =>
            setCurrent((active) =>
              active?.tradeIn.id === tradeInId &&
              active.editorSession === editorSession
                ? null
                : active
            )
          }
          onSaved={(tradeInId, editorSession) =>
            setCurrent((active) =>
              active?.tradeIn.id === tradeInId &&
              active.editorSession === editorSession
                ? null
                : active
            )
          }
          tradeIn={current.tradeIn}
        />
      )}
    </>
  );
}

describe("TradeInResalePriceModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not let an old save close the editor of a different trade-in", async () => {
    let resolveSave: ((value: TradeIn) => void) | undefined;
    mocks.updateTradeIn.mockReturnValue(
      new Promise<TradeIn>((resolve) => {
        resolveSave = resolve;
      })
    );
    render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "Abrir A" }));
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    fireEvent.click(screen.getByRole("button", { name: "Abrir B" }));
    expect(screen.getByText(RET_B_RE)).toBeInTheDocument();

    resolveSave?.(tradeIn("ti-a", "RET-A"));

    await waitFor(() => {
      expect(screen.getByText(RET_B_RE)).toBeInTheDocument();
    });
    expect(screen.queryByText(RET_A_RE)).not.toBeInTheDocument();
  });

  it("does not let an old save close a reopened editor for the same trade-in", async () => {
    let resolveSave: ((value: TradeIn) => void) | undefined;
    mocks.updateTradeIn.mockReturnValue(
      new Promise<TradeIn>((resolve) => {
        resolveSave = resolve;
      })
    );
    render(<Harness />);

    fireEvent.click(screen.getByRole("button", { name: "Abrir A" }));
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    fireEvent.click(screen.getByRole("button", { name: "Abrir A" }));
    expect(screen.getByText(RET_A_RE)).toBeInTheDocument();

    resolveSave?.(tradeIn("ti-a", "RET-A"));

    await waitFor(() => {
      expect(screen.getByText(RET_A_RE)).toBeInTheDocument();
    });
  });
});
