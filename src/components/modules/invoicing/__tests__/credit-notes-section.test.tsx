// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  canManageStock: { value: true },
  canCreatePayments: { value: true },
  listSaleCreditNotes: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock("@/hooks/use-can", () => ({
  useCan: (permissions: { parts?: string[]; payments?: string[] }) => {
    if (permissions.payments?.includes("create")) {
      return mocks.canCreatePayments.value;
    }
    if (permissions.parts?.includes("manageCatalog")) {
      return mocks.canManageStock.value;
    }
    return true;
  },
}));

vi.mock("@/lib/api-invoicing", () => ({
  listJobCreditNotes: vi.fn(),
  listSaleCreditNotes: mocks.listSaleCreditNotes,
  openInvoicePdf: vi.fn(),
}));

vi.mock("@/lib/open-pdf", () => ({
  openPdfBlankWindow: vi.fn(),
}));

const dialogProps = vi.hoisted(() => ({ current: null as null | object }));
vi.mock("../credit-note-dialog", () => ({
  default: (props: object) => {
    dialogProps.current = props;
    return null;
  },
}));

import CreditNotesSection from "../credit-notes-section";

const NC_ONE_TEXT = /NC 1/;

const baseProps = {
  docId: "doc-1",
  docType: "FR" as const,
  entityId: "sale-1",
  entityKind: "sale" as const,
  onChanged: vi.fn(),
  payments: [{ amount: 100, method: "CASH" }],
};

describe("CreditNotesSection — permissões", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canCreatePayments.value = true;
    mocks.canManageStock.value = true;
    mocks.listSaleCreditNotes.mockResolvedValue([
      {
        createdAt: "2026-01-01T10:00:00Z",
        creditDocId: "nc-1",
        creditDocNumber: "NC 1",
        creditTotalCents: 1000,
        id: "cn-1",
        lines: [],
        reason: "Devolução",
        reference: "VND-1-NC1",
        returnStock: false,
        status: "issued",
      },
    ]);
  });

  it("sem payments:create a ação e o botão do PDF não aparecem", async () => {
    mocks.canCreatePayments.value = false;

    render(<CreditNotesSection {...baseProps} />);

    expect(screen.queryByText("credit_note.action")).toBeNull();
    expect(await screen.findByText(NC_ONE_TEXT)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "credit_note.open_pdf" })
    ).toBeNull();
  });

  it("a pré-visualização só soma notas confirmadas — falhadas não contam", async () => {
    mocks.listSaleCreditNotes.mockResolvedValue([
      {
        createdAt: "2026-01-01T10:00:00Z",
        creditDocId: "nc-1",
        creditDocNumber: "NC 1",
        creditTotalCents: 1000,
        id: "cn-1",
        lines: [],
        reason: "Devolução",
        reference: "VND-1-NC1",
        returnStock: false,
        status: "issued",
      },
      {
        createdAt: "2026-01-02T10:00:00Z",
        creditDocId: null,
        creditDocNumber: null,
        creditTotalCents: 2000,
        id: "cn-2",
        lines: [],
        reason: "Tentativa falhada",
        reference: "VND-1-NC2",
        returnStock: false,
        status: "failed",
      },
    ]);

    render(<CreditNotesSection {...baseProps} />);
    (await screen.findByText("credit_note.action")).click();

    expect(dialogProps.current).toMatchObject({ creditedTotalCents: 1000 });
  });

  it("com payments:create a ação e o PDF ficam visíveis", async () => {
    render(<CreditNotesSection {...baseProps} />);

    expect(screen.getByText("credit_note.action")).toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: "credit_note.open_pdf" })
    ).toBeInTheDocument();
  });
});
