// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAiInboxStore } from "@/stores/ai-inbox";
import InboxPage from "..";

const mocks = vi.hoisted(() => ({
  fetchStatus: vi.fn(),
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

const realFetchStatus = useAiInboxStore.getState().fetchStatus;

function conversationCalls() {
  return mocks.get.mock.calls.filter(([url]) =>
    String(url).startsWith("/inbox/conversations?")
  ).length;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("inbox polling by module state", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.fetchStatus.mockResolvedValue(true);
    useAiInboxStore.setState({
      enabled: false,
      fetchStatus: mocks.fetchStatus,
    });
    mocks.post.mockResolvedValue({ data: {} });
    mocks.get.mockImplementation((url: string) => {
      if (url === "/users") {
        return Promise.resolve({ data: { users: [] } });
      }
      if (url.startsWith("/inbox/conversations?")) {
        return Promise.resolve({ data: { data: [] } });
      }
      return Promise.resolve({ data: { data: [] } });
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not start inbox-data polling while the module is disabled", async () => {
    render(<InboxPage />);
    await flush();

    expect(conversationCalls()).toBe(0);

    await advance(15_000);
    await advance(15_000);

    expect(conversationCalls()).toBe(0);
  });

  it("polls while active and stops after a module-required response", async () => {
    useAiInboxStore.setState({ enabled: true });
    mocks.get.mockImplementation((url: string) => {
      if (url.startsWith("/inbox/conversations?")) {
        return Promise.reject({ code: "CLOUD_MODULE_REQUIRED" });
      }
      return Promise.resolve({ data: { data: [] } });
    });

    render(<InboxPage />);
    await flush();
    expect(conversationCalls()).toBe(1);

    await advance(15_000);
    await advance(15_000);
    expect(conversationCalls()).toBe(1);
  });

  it("resumes inbox-data polling when the module becomes active again", async () => {
    useAiInboxStore.setState({ enabled: true });
    let rejectConversations = true;
    mocks.get.mockImplementation((url: string) => {
      if (url.startsWith("/inbox/conversations?")) {
        return rejectConversations
          ? Promise.reject({ code: "CLOUD_MODULE_REQUIRED" })
          : Promise.resolve({ data: { data: [] } });
      }
      return Promise.resolve({ data: { data: [] } });
    });

    render(<InboxPage />);
    await flush();
    expect(conversationCalls()).toBe(1);

    rejectConversations = false;
    await advance(60_000);
    await flush();

    expect(mocks.fetchStatus).toHaveBeenCalled();
    expect(conversationCalls()).toBeGreaterThan(1);
  });

  it("restores polling through the real status store action", async () => {
    let inboxEnabled = false;
    useAiInboxStore.setState({
      enabled: false,
      fetchStatus: realFetchStatus,
    });
    mocks.get.mockImplementation((url: string) => {
      if (url === "/inbox/status") {
        return Promise.resolve({ data: { enabled: inboxEnabled } });
      }
      if (url === "/users") {
        return Promise.resolve({ data: { users: [] } });
      }
      return Promise.resolve({ data: { data: [] } });
    });

    render(<InboxPage />);
    await flush();
    expect(conversationCalls()).toBe(0);

    inboxEnabled = true;
    await advance(60_000);
    await flush();

    expect(useAiInboxStore.getState().enabled).toBe(true);
    expect(conversationCalls()).toBe(1);
  });
});
