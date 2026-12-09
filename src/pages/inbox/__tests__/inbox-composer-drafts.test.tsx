// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAiInboxStore } from "@/stores/ai-inbox";
import InboxPage from "..";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/api", () => ({
  default: { get: mocks.get, post: mocks.post },
  getErrorMessage: () => "error",
}));
vi.mock("@/hooks/use-can", () => ({ useCan: () => true }));

function conversation(id: string, name: string) {
  return {
    aiPausedAt: null,
    aiReplyCount: 0,
    assignedTo: null,
    channel: "whatsapp",
    customer: { id: `customer-${id}`, name },
    escalatedAt: null,
    handoffSummary: null,
    id,
    lastInboundAt: "2026-12-09T10:00:00.000Z",
    lastMessageAt: "2026-12-09T10:00:00.000Z",
    lastMessagePreview: "olá",
    lastOutboundAt: null,
    phone: "351900000000",
    status: "OPEN",
    unreadCount: 0,
  };
}

const convA = conversation("conv-a", "Cliente A");
const convB = conversation("conv-b", "Cliente B");

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function openConversation(name: string) {
  fireEvent.click(screen.getByText(name));
  await flush();
}

describe("inbox composer drafts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    useAiInboxStore.setState({ enabled: true });
    mocks.post.mockResolvedValue({ data: {} });
    mocks.get.mockImplementation((url: string) => {
      if (url === "/users") {
        return Promise.resolve({ data: { users: [] } });
      }
      if (url === "/inbox/drafts") {
        return Promise.resolve({ data: { data: [] } });
      }
      if (url === "/inbox/conversations/conv-a") {
        return Promise.resolve({ data: { data: convA } });
      }
      if (url === "/inbox/conversations/conv-b") {
        return Promise.resolve({ data: { data: convB } });
      }
      if (url.startsWith("/inbox/conversations?")) {
        return Promise.resolve({ data: { data: [convA, convB] } });
      }
      return Promise.resolve({ data: { data: [] } });
    });
  });

  it("dois Enter seguidos enviam uma vez com chave de idempotência", async () => {
    render(<InboxPage />);
    await flush();
    await openConversation("Cliente A");
    const composer = screen.getByPlaceholderText("inbox.reply_placeholder");
    fireEvent.change(composer, { target: { value: "resposta pronta" } });

    fireEvent.keyDown(composer, { key: "Enter" });
    fireEvent.keyDown(composer, { key: "Enter" });
    await flush();

    const replyCalls = mocks.post.mock.calls.filter(([url]) =>
      String(url).endsWith("/reply")
    );
    expect(replyCalls).toHaveLength(1);
    const payload = replyCalls[0]?.[1] as {
      idempotencyKey?: string;
      texto?: string;
    };
    expect(payload.texto).toBe("resposta pronta");
    expect(payload.idempotencyKey).toEqual(expect.any(String));
    expect(payload.idempotencyKey?.length).toBeGreaterThanOrEqual(8);
  });

  it("guarda um rascunho por conversa no browser e restaura-o ao reabrir", async () => {
    const first = render(<InboxPage />);
    await flush();

    await openConversation("Cliente A");
    const composer = screen.getByPlaceholderText("inbox.reply_placeholder");
    fireEvent.change(composer, { target: { value: "rascunho da conversa A" } });

    await openConversation("Cliente B");
    expect(screen.getByPlaceholderText("inbox.reply_placeholder")).toHaveValue(
      ""
    );
    fireEvent.change(screen.getByPlaceholderText("inbox.reply_placeholder"), {
      target: { value: "rascunho da conversa B" },
    });

    await openConversation("Cliente A");
    expect(screen.getByPlaceholderText("inbox.reply_placeholder")).toHaveValue(
      "rascunho da conversa A"
    );

    first.unmount();
    render(<InboxPage />);
    await flush();
    await openConversation("Cliente A");
    expect(screen.getByPlaceholderText("inbox.reply_placeholder")).toHaveValue(
      "rascunho da conversa A"
    );

    await openConversation("Cliente B");
    expect(screen.getByPlaceholderText("inbox.reply_placeholder")).toHaveValue(
      "rascunho da conversa B"
    );
  });
});
