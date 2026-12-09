// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearLegacyInboxComposerDrafts,
  inboxComposerDraftKey,
} from "@/lib/inbox-composer-drafts";
import { useAiInboxStore } from "@/stores/ai-inbox";
import { useAuthStore } from "@/stores/auth";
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

function setAuthUser(id = "user-1") {
  useAuthStore.setState({
    isAuthenticated: true,
    isLoading: false,
    user: {
      email: `${id}@example.com`,
      id,
      image: null,
      isActive: true,
      mustChangePassword: false,
      name: id,
      role: "OWNER",
      twoFactorEnabled: false,
      username: id,
    },
  });
}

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
    setAuthUser();
    useAiInboxStore.setState({ enabled: true });
    mocks.post.mockReset().mockResolvedValue({ data: { ok: true } });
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
    mocks.post.mockResolvedValueOnce({
      data: { ok: false, status: "SENDING" },
    });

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
    const stored = JSON.parse(
      window.localStorage.getItem(inboxComposerDraftKey("user-1", "conv-a")) ??
        "{}"
    ) as { idempotencyKey?: string };
    expect(stored.idempotencyKey).toBe(payload.idempotencyKey);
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
  it("retoma a mesma chave após 202 ou reload e usa outra após editar", async () => {
    mocks.post.mockResolvedValue({ data: { ok: false, status: "SENDING" } });
    const first = render(<InboxPage />);
    await flush();
    await openConversation("Cliente A");

    const composer = () =>
      screen.getByPlaceholderText("inbox.reply_placeholder");
    async function send() {
      fireEvent.keyDown(composer(), { key: "Enter" });
      await flush();
      return mocks.post.mock.lastCall?.[1];
    }

    fireEvent.change(composer(), { target: { value: "resposta A" } });
    const original = await send();
    expect(composer()).toHaveValue("resposta A");
    expect(original.idempotencyKey).toEqual(expect.any(String));

    await openConversation("Cliente B");
    fireEvent.change(composer(), { target: { value: "resposta A" } });
    const other = await send();
    expect(other.idempotencyKey).not.toBe(original.idempotencyKey);

    first.unmount();
    render(<InboxPage />);
    await flush();
    await openConversation("Cliente A");
    expect(composer()).toHaveValue("resposta A");
    expect(await send()).toEqual(original);

    fireEvent.change(composer(), { target: { value: "resposta editada" } });
    mocks.post.mockResolvedValueOnce({ data: { ok: true } });
    const edited = await send();
    expect(edited.texto).toBe("resposta editada");
    expect(edited.idempotencyKey).not.toBe(original.idempotencyKey);
    expect(composer()).toHaveValue("");

    await openConversation("Cliente B");
    expect(await send()).toEqual(other);
    await openConversation("Cliente A");
    expect(composer()).toHaveValue("");
  });

  it("uma confirmação atrasada preserva novas edições e a conversa aberta", async () => {
    let confirm: (() => void) | undefined;
    mocks.post.mockReturnValueOnce(
      new Promise((resolve) => {
        confirm = () => resolve({ data: { ok: true } });
      })
    );
    render(<InboxPage />);
    await flush();
    await openConversation("Cliente A");
    const composer = () =>
      screen.getByPlaceholderText("inbox.reply_placeholder");
    fireEvent.change(composer(), { target: { value: "resposta A" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    fireEvent.change(composer(), { target: { value: "nova resposta A" } });

    await openConversation("Cliente B");
    fireEvent.change(composer(), { target: { value: "resposta B" } });
    await act(async () => {
      confirm?.();
      await Promise.resolve();
    });
    expect(composer()).toHaveValue("resposta B");

    await openConversation("Cliente A");
    expect(composer()).toHaveValue("nova resposta A");
  });

  it("gravar ou limpar numa aba preserva o rascunho de outra conversa noutra aba", async () => {
    window.localStorage.setItem(
      inboxComposerDraftKey("user-1", "conv-a"),
      JSON.stringify({ text: "rascunho anterior" })
    );
    const firstTab = render(<InboxPage />);
    const secondTab = render(<InboxPage />);
    await flush();
    const composer = (container: HTMLElement) =>
      within(container).getByPlaceholderText("inbox.reply_placeholder");

    fireEvent.click(within(firstTab.container).getByText("Cliente A"));
    await flush();
    expect(composer(firstTab.container)).toHaveValue("rascunho anterior");

    fireEvent.click(within(secondTab.container).getByText("Cliente B"));
    await flush();
    fireEvent.change(composer(secondTab.container), {
      target: { value: "resposta B" },
    });
    fireEvent.change(composer(firstTab.container), {
      target: { value: "resposta A" },
    });
    fireEvent.keyDown(composer(firstTab.container), { key: "Enter" });
    await flush();

    firstTab.unmount();
    secondTab.unmount();
    render(<InboxPage />);
    await flush();
    await openConversation("Cliente A");
    expect(screen.getByPlaceholderText("inbox.reply_placeholder")).toHaveValue(
      ""
    );
    await openConversation("Cliente B");
    expect(screen.getByPlaceholderText("inbox.reply_placeholder")).toHaveValue(
      "resposta B"
    );
  });

  it("a limpeza da abertura apaga rascunhos antigos sem dono", () => {
    window.localStorage.setItem(
      "oficinaos.inbox-drafts.v1",
      JSON.stringify({ "conv-a": "rascunho antigo" })
    );
    window.localStorage.setItem(
      "oficinaos.inbox-drafts.v1:conv-a",
      JSON.stringify({ text: "rascunho antigo" })
    );
    const userKey = inboxComposerDraftKey("user-1", "conv-a");
    window.localStorage.setItem(
      userKey,
      JSON.stringify({ text: "rascunho novo" })
    );

    clearLegacyInboxComposerDrafts();

    expect(window.localStorage.getItem("oficinaos.inbox-drafts.v1")).toBeNull();
    expect(
      window.localStorage.getItem("oficinaos.inbox-drafts.v1:conv-a")
    ).toBeNull();
    expect(window.localStorage.getItem(userKey)).not.toBeNull();
  });

  it("isola rascunhos por utilizador e o logout apaga só os desse utilizador", async () => {
    window.localStorage.setItem(
      inboxComposerDraftKey("user-1", "conv-a"),
      JSON.stringify({ idempotencyKey: "key-user-1", text: "rascunho user 1" })
    );
    window.localStorage.setItem(
      inboxComposerDraftKey("user-2", "conv-a"),
      JSON.stringify({ idempotencyKey: "key-user-2", text: "rascunho user 2" })
    );
    const first = render(<InboxPage />);
    await flush();
    await openConversation("Cliente A");
    expect(screen.getByPlaceholderText("inbox.reply_placeholder")).toHaveValue(
      "rascunho user 1"
    );

    let finishSignout: (() => void) | undefined;
    mocks.post.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSignout = () => resolve({ data: {} });
        })
    );
    let logoutPromise: Promise<void> | undefined;
    await act(async () => {
      logoutPromise = useAuthStore.getState().logout();
      await Promise.resolve();
    });
    const user1Key = inboxComposerDraftKey("user-1", "conv-a");
    expect(window.localStorage.getItem(user1Key)).toBeNull();

    window.localStorage.setItem(
      user1Key,
      JSON.stringify({ idempotencyKey: "key-recreated", text: "recriado" })
    );
    await act(async () => {
      finishSignout?.();
      await logoutPromise;
    });

    expect(window.localStorage.getItem(user1Key)).toBeNull();
    expect(
      window.localStorage.getItem(inboxComposerDraftKey("user-2", "conv-a"))
    ).not.toBeNull();

    first.unmount();
    setAuthUser("user-2");
    render(<InboxPage />);
    await flush();
    await openConversation("Cliente A");
    expect(screen.getByPlaceholderText("inbox.reply_placeholder")).toHaveValue(
      "rascunho user 2"
    );
  });
});
