import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AxiosError } from "axios";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "../api/client";
import { ExperimentalChatPage } from "../features/experimental-chat/ExperimentalChatPage";
import { ProtectedRoute } from "../routes/guards/ProtectedRoute";
import { tokenService } from "../services/token.service";
import { useAuthStore } from "../store/auth.store";
import { useThemeStore } from "../store/theme.store";
import type { User } from "../types/auth";

const { socketFactory } = vi.hoisted(() => ({ socketFactory: vi.fn() }));
vi.mock("socket.io-client", () => ({ io: socketFactory }));

function mockSocket() {
  type Listener = (value?: unknown) => void;
  const listeners = new Map<string, Set<Listener>>();
  const emitWithAck = vi.fn().mockResolvedValue({ ok: true });
  return {
    active: true,
    connected: true,
    on: vi.fn((event: string, listener: Listener) => {
      const handlers = listeners.get(event) ?? new Set<Listener>();
      handlers.add(listener);
      listeners.set(event, handlers);
    }),
    off: vi.fn((event: string, listener: Listener) => listeners.get(event)?.delete(listener)),
    removeAllListeners: vi.fn(() => listeners.clear()),
    disconnect: vi.fn(),
    connect: vi.fn(),
    emit: vi.fn(),
    emitWithAck,
    timeout: vi.fn(() => ({ emitWithAck })),
    receive: (event: string, value?: unknown) => {
      for (const handler of [...(listeners.get(event) ?? [])]) handler(value);
    }
  };
}

const first = { _id: "first" } as User;
const second = { _id: "second" } as User;

function showPage(professional = false) {
  return render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={[professional ? "/experimental/chat/new" : "/experimental/chat"]}>
          <Routes>
            <Route element={<ProtectedRoute />}>
              <Route path="/experimental/chat" element={<ExperimentalChatPage />} />
              <Route path="/experimental/chat/new" element={<ExperimentalChatPage professional />} />
            </Route>
            <Route path="/login" element={<p>Login screen</p>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </StrictMode>
  );
}

const prefix = "/api/experimental-chat/v1/communities";
const groupsPath = `${prefix}/community/groups`;
const permissions = { canRead: true, canPost: false, canModerate: false };
const community = {
  id: "community", name: "Private studies", category: "SUBJECT", visibility: "PRIVATE",
  membershipRole: "MEMBER", permissions
};
const groups = [
  { id: "first-group", name: "Algorithms", description: "Compare sorting algorithms", type: "DISCUSSION" },
  { id: "second-group", name: "Databases", description: "Review indexes", type: "DISCUSSION" }
];
const response = (data: unknown) => ({ data: { data } });
const page = (items: unknown[]) => response({ items, nextCursor: null });

function mockCapabilities(enabled: boolean) {
  return vi.spyOn(apiClient, "get").mockImplementation(async (url) =>
    url.endsWith("/capabilities") ? response({ enabled }) : page([])
  );
}

const savedGroupMessage = (text: string, senderId = "member", clientMessageId?: string) => ({
  id: "saved-1", conversationId: "conversation-first-group", senderId, text, clientMessageId,
  sender: { id: senderId, name: "Java Classmate" }, sequence: 1, revision: 1, createdAt: "2026-11-12T09:00:00Z"
});

describe("professional experimental chat", () => {
  it("drills into communities, filters groups, and shows readable authorized details", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    mockWorkspace(undefined, [savedGroupMessage("Private community discussion")]);
    showPage(true);
    fireEvent.click(await screen.findByRole("button", { name: "Communities" }));
    const search = await screen.findByRole("searchbox", { name: "Search communities" });
    fireEvent.change(search, { target: { value: "No match" } });
    expect(await screen.findByText("No matching communities.")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "Private" } });
    fireEvent.click(await screen.findByRole("button", { name: /Private studies/ }));
    expect(screen.getByRole("heading", { name: "Discussion groups" })).toHaveFocus();
    const groupSearch = screen.getByRole("searchbox", { name: "Search groups" });
    fireEvent.change(groupSearch, { target: { value: "zzz" } });
    expect(await screen.findByText("No matching groups.")).toBeInTheDocument();
    fireEvent.change(groupSearch, { target: { value: "algo" } });
    fireEvent.click(await screen.findByRole("button", { name: /Algorithms/ }));
    expect(await screen.findByText("Private community discussion")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message" })).not.toBeInTheDocument();
    fireEvent.click(document.querySelector<HTMLButtonElement>(".chat-details-wide")!);
    const details = within(document.querySelector<HTMLElement>(".chat-details")!);
    for (const text of ["Discussion", "Private", "Member", "Read-only", "Compare sorting algorithms"]) {
      expect(details.getByText(text)).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("button", { name: "Back to communities" }));
    expect(screen.getByRole("searchbox", { name: "Search communities" })).toHaveValue("Private");
    expect(screen.getByText("Private community discussion")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /Private studies/ }));
    expect(screen.getByRole("searchbox", { name: "Search groups" })).toHaveValue("algo");
    fireEvent.click(document.querySelector<HTMLButtonElement>(".chat-mobile-back button")!);
    expect(screen.queryByText("Private community discussion")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Direct Messages" }));
    expect(screen.getByRole("button", { name: "Direct Messages" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("searchbox", { name: "Search groups" })).not.toBeInTheDocument();
    expect(socketFactory).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes on group revocation and ignores a late history response", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    const get = mockWorkspace();
    const fallback = get.getMockImplementation()!;
    let resolveHistory!: (value: ReturnType<typeof response>) => void;
    const pendingHistory = new Promise<ReturnType<typeof response>>((resolve) => { resolveHistory = resolve; });
    let historySignal: AbortSignal | undefined;
    get.mockImplementation((url, config) => {
      if (!url.endsWith("/messages")) return fallback(url, config);
      historySignal = config?.signal as AbortSignal;
      return pendingHistory;
    });
    showPage(true);
    fireEvent.click(await screen.findByRole("button", { name: "Communities" }));
    fireEvent.click(await screen.findByRole("button", { name: /Private studies/ }));
    const socket = connectWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: /Algorithms/ }));
    await screen.findByRole("heading", { name: "Loading message history…" });
    act(() => socket.receive("group:access-changed", { communityId: community.id, groupId: groups[0].id, allowed: false }));
    await screen.findByRole("heading", { name: "Group unavailable" });
    expect(socket.emit).toHaveBeenCalledWith("group:unsubscribe", { communityId: community.id, groupId: groups[0].id });
    expect(historySignal?.aborted).toBe(true);
    await act(async () => { resolveHistory(response({ items: [savedGroupMessage("Late private history")], nextCursor: null, syncCursor: "after.1" })); });
    expect(screen.queryByText("Late private history")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Algorithms/ })).not.toBeInTheDocument();
  });

  it("clears the student picker and cancels pending discovery on account switch", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    const originalModal = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    let complete!: (value: ReturnType<typeof response>) => void;
    let signal: AbortSignal | undefined;
    vi.spyOn(apiClient, "get").mockImplementation(async (url, config) => {
      if (url.endsWith("/capabilities")) return response({ enabled: true });
      if (url.endsWith("/students")) {
        signal = config?.signal as AbortSignal;
        return new Promise((resolve) => { complete = resolve; });
      }
      return response({ items: [], nextCursor: null, writesAvailable: true });
    });
    try {
      showPage(true);
      fireEvent.click(await screen.findByRole("button", { name: "New Message" }));
      fireEvent.change(screen.getByRole("searchbox", { name: "Search students" }), { target: { value: "Student" } });
      await waitFor(() => expect(signal).toBeDefined());
      act(() => useAuthStore.getState().setSession(second, "second-token"));
      expect(signal?.aborted).toBe(true);
      await act(async () => { complete(page([{ id: "old-peer", name: "Previous account’s result" }])); });
      expect(screen.queryByText("Previous account’s result")).not.toBeInTheDocument();
      fireEvent.click(await screen.findByRole("button", { name: "New Message" }));
      expect(screen.getByRole("searchbox", { name: "Search students" })).toHaveValue("");
    } finally {
      HTMLDialogElement.prototype.showModal = originalModal;
    }
  });

  it("filters loaded chats in inbox order and debounces student discovery before selecting a peer once", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    const originalModal = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    const recent = { id: "recent", peer: { id: "peer", name: "Tara Stone" }, preview: "Attachment",
      lastActivityAt: "2026-11-12T09:00:00Z" };
    const older = { id: "older", peer: { id: "another", name: "Tara Rivers" }, preview: "Earlier",
      lastActivityAt: "2026-11-10T09:00:00Z" };
    const get = vi.spyOn(apiClient, "get").mockImplementation(async (url, config) => {
      if (url.endsWith("/capabilities")) return response({ enabled: true });
      if (url.endsWith("/conversations")) return response({ items: [recent, older], nextCursor: null, writesAvailable: true });
      if (url.endsWith("/students")) return page((config?.params as { q?: string } | undefined)?.q === "nobody" ? [] : [{
        ...recent.peer, department: "Computing", academicYear: 2
      }]);
      return response({ items: [], nextCursor: null, hasMore: false, syncCursor: "after.0" });
    });
    let finish!: (value: ReturnType<typeof response>) => void;
    const post = vi.spyOn(apiClient, "post").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    try {
      showPage(true);
      const opener = await screen.findByRole("button", { name: "New Message" });
      const inbox = screen.getByRole("navigation", { name: "Direct conversations" });
      expect(within(inbox).getAllByRole("listitem").map((row) => row.textContent)).toEqual([
        expect.stringContaining(recent.peer.name), expect.stringContaining(older.peer.name)
      ]);
      fireEvent.change(screen.getByRole("searchbox", { name: "Search chats" }), { target: { value: "rivers" } });
      expect(within(inbox).queryByText(recent.peer.name)).not.toBeInTheDocument();
      expect(within(inbox).getByText(older.peer.name)).toBeInTheDocument();
      fireEvent.click(opener);
      const picker = screen.getByRole("dialog", { name: "New Message" });
      const input = within(picker).getByRole("searchbox", { name: "Search students" });
      expect(input).toHaveFocus();
      fireEvent.change(input, { target: { value: "Ta" } });
      fireEvent.change(input, { target: { value: "nobody" } });
      expect(get.mock.calls.some(([url]) => url.endsWith("/students"))).toBe(false);
      expect(await within(picker).findByText("No eligible students found.")).toBeInTheDocument();
      expect(get.mock.calls.filter(([url]) => url.endsWith("/students"))).toHaveLength(1);
      fireEvent.change(input, { target: { value: "Tara" } });
      const student = await within(picker).findByRole("button", { name: /Tara Stone.*Computing.*Year 2/ });
      fireEvent.click(student);
      fireEvent.click(student);
      expect(post).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/conversations\/direct$/), { peerUserId: "peer" }, expect.anything());
      await act(async () => { finish(response(recent)); });
      expect(await screen.findByRole("heading", { name: "No messages yet." })).toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "New Message" })).not.toBeInTheDocument();
    } finally {
      HTMLDialogElement.prototype.showModal = originalModal;
    }
  });

  it("keeps access and loading states outside the workspace", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    let finish!: (value: ReturnType<typeof response>) => void;
    vi.spyOn(apiClient, "get").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    showPage(true);
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
    await act(async () => { finish(response({ enabled: false })); });
    expect(await screen.findByRole("heading", { name: "Chat is unavailable" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Chat sections" })).not.toBeInTheDocument();
    expect(socketFactory).not.toHaveBeenCalled();
  });

  it("shows empty conversations, opens the community list, and retries failed capabilities", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    const get = vi.spyOn(apiClient, "get").mockRejectedValue(new Error("offline"));
    showPage(true);
    const retry = await screen.findByRole("button", { name: "Retry access" });
    get.mockImplementation(async (url) => url.endsWith("/capabilities") ? response({ enabled: true }) : page([]));
    fireEvent.click(retry);
    expect(await screen.findByText("No direct conversations yet.")).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Chat sidebar" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Conversation workspace" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Communities" }));
    expect(await screen.findByText("No accessible communities.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Communities" })).toHaveAttribute("aria-pressed", "true");
    expect(socketFactory).toHaveBeenCalledTimes(1);
  });

  it("selects a conversation, toggles details, hides revoked history and resets on account switch", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    const peer = { id: "partner", name: "Lab partner" };
    const conversation = { id: "conversation", peer, lastActivityAt: "2026-11-12T09:00:00Z", preview: "Private preview" };
    const message = { ...savedGroupMessage("Private history"), conversationId: conversation.id };
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.endsWith("/capabilities")) return response({ enabled: true });
      if (url.endsWith("/conversations")) return response({ nextCursor: null, writesAvailable: true,
        items: useAuthStore.getState().user?._id === first._id ? [conversation] : [] });
      if (url.endsWith("/messages")) return response({ items: [message], nextCursor: null, syncCursor: "after.1" });
      return response({ items: [], hasMore: false, syncCursor: "after.1" });
    });
    showPage(true);
    const row = await screen.findByRole("button", { name: /Lab partner/ });
    const socket = connectWorkspace();
    fireEvent.click(row);
    expect(await screen.findByText("Private history")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Attach images" })).toBeInTheDocument();
    const toggle = document.querySelector<HTMLButtonElement>(".chat-details-wide")!;
    fireEvent.click(toggle);
    const panel = document.querySelector<HTMLElement>(".chat-details")!;
    expect(panel).not.toHaveAttribute("hidden");
    expect(within(panel).getByText("Allowed")).toBeInTheDocument();
    fireEvent.keyDown(toggle, { key: "Escape" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(document.querySelector<HTMLButtonElement>(".chat-mobile-back button")!);
    expect(screen.queryByText("Private history")).not.toBeInTheDocument();
    fireEvent.click(row);
    await screen.findByText("Private history");
    act(() => socket.receive("conversation:accessRevoked", { conversationId: conversation.id }));
    expect(await screen.findByRole("heading", { name: "Conversation unavailable" })).toBeInTheDocument();
    expect(screen.queryByText("Private preview")).not.toBeInTheDocument();
    expect(screen.queryByText("Private history")).not.toBeInTheDocument();
    act(() => useAuthStore.getState().setSession(second, "second-token"));
    expect(await screen.findByText("No direct conversations yet.")).toBeInTheDocument();
    expect(screen.queryByText("Lab partner")).not.toBeInTheDocument();
    expect(socket.disconnect).toHaveBeenCalled();
  });

  it("shows a history loading state, a recoverable error, and the empty timeline after retry", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    let rejectHistory!: (error: Error) => void;
    const unavailable = new Promise<never>((_, reject) => { rejectHistory = reject; });
    let recovered = false;
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.endsWith("/capabilities")) return response({ enabled: true });
      if (url.endsWith("/conversations")) return response({ nextCursor: null, writesAvailable: true, items: [{
        id: "retry-conversation", preview: "", lastActivityAt: "2026-11-12T09:00:00Z", peer: { id: "peer", name: "Study partner" }
      }] });
      if (url.endsWith("/messages") && !recovered) return unavailable;
      return response({ items: [], nextCursor: null, hasMore: false, syncCursor: "after.0" });
    });
    showPage(true);
    fireEvent.click(await screen.findByRole("button", { name: /Study partner/ }));
    expect(await screen.findByRole("heading", { name: "Loading message history…" })).toBeInTheDocument();
    await act(async () => { rejectHistory(new Error("offline")); });
    recovered = true;
    fireEvent.click(await screen.findByRole("button", { name: "Retry history" }));
    expect(await screen.findByRole("heading", { name: "No messages yet." })).toBeInTheDocument();
  });
});

function mockWorkspace(readGroup = () => Promise.resolve(response({ membershipRole: "MEMBER", permissions })),
  historyItems: unknown[] = []) {
  vi.spyOn(apiClient, "post").mockImplementation(async (url) => {
    if (!url.endsWith("/conversation")) throw new Error("Unexpected request");
    const groupId = url.split("/").at(-2);
    return response({ id: `conversation-${groupId}`, type: "GROUP", writesAvailable: true });
  });
  return vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
    if (url.endsWith("/capabilities")) return response({ enabled: true });
    if (url === prefix) return page([community]);
    if (url === groupsPath) return page(groups);
    if (url.endsWith("/access")) return readGroup();
    if (url.endsWith("/messages")) return response({ items: historyItems, nextCursor: null, syncCursor: "after.0" });
    if (url.endsWith("/changes")) return response({ items: [], hasMore: false, syncCursor: "after.0" });
    throw new Error("Unexpected request");
  });
}

function connectWorkspace() {
  const socket = socketFactory.mock.results.at(-1)?.value as ReturnType<typeof mockSocket>;
  act(() => socket.receive("connect"));
  return socket;
}

beforeEach(() => {
  socketFactory.mockReset().mockImplementation(mockSocket);
  useAuthStore.getState().clearSession();
});

afterEach(() => {
  cleanup();
  useAuthStore.getState().clearSession();
  useThemeStore.getState().setTheme("dark");
  vi.restoreAllMocks();
});

describe("experimental chat page", () => {
  it("redirects signed-out viewers without checking access or opening a socket", () => {
    const request = mockCapabilities(true);
    showPage();
    expect(screen.getByText("Login screen")).toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
    expect(socketFactory).not.toHaveBeenCalled();
  });

  it("requires a positive server capability to open a socket", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    mockCapabilities(false);
    showPage();
    expect(await screen.findByText("Unavailable")).toBeInTheDocument();
    expect(socketFactory).not.toHaveBeenCalled();
  });

  it("shows a capability error without opening a socket", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    vi.spyOn(apiClient, "get").mockRejectedValue(new Error("offline"));
    showPage();
    expect(await screen.findByText("Unable to verify")).toBeInTheDocument();
    expect(socketFactory).not.toHaveBeenCalled();
  });

  it("reports connection states and opens only one namespace connection under StrictMode", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    mockCapabilities(true);
    const { unmount } = showPage();
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1));
    expect(socketFactory).toHaveBeenCalledWith(expect.stringMatching(/\/experimental-chat$/), expect.objectContaining({
      auth: { token: "first-token" },
      autoConnect: false
    }));
    expect(screen.getByText("Connecting")).toBeInTheDocument();
    const socket = socketFactory.mock.results[0].value as ReturnType<typeof mockSocket>;
    act(() => socket.receive("connect"));
    expect(screen.getByText("Connected")).toBeInTheDocument();
    act(() => socket.receive("connect_error"));
    expect(screen.getByText("Connection error")).toBeInTheDocument();
    act(() => socket.receive("disconnect", "transport close"));
    expect(screen.getByText("Disconnected")).toBeInTheDocument();
    unmount();
    expect(socket.removeAllListeners).toHaveBeenCalledOnce();
    expect(socket.disconnect).toHaveBeenCalledOnce();
  });

  it("rotates the token, rechecks the next account, and disconnects on logout", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    const capabilities = mockCapabilities(true);
    showPage();
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1));
    act(() => tokenService.set("refreshed-token"));
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(2));
    expect(socketFactory.mock.calls[1][1].auth.token).toBe("refreshed-token");
    expect(socketFactory.mock.results[0].value.disconnect).toHaveBeenCalledOnce();
    const checksBeforeSwitch = capabilities.mock.calls.length;
    act(() => useAuthStore.getState().setSession(second, "second-token"));
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(3));
    expect(capabilities.mock.calls.length).toBeGreaterThan(checksBeforeSwitch);
    expect(socketFactory.mock.calls[2][1].auth.token).toBe("second-token");
    expect(socketFactory.mock.results[1].value.disconnect).toHaveBeenCalledOnce();
    act(() => useAuthStore.getState().clearSession());
    expect(await screen.findByText("Login screen")).toBeInTheDocument();
    expect(socketFactory.mock.results[2].value.disconnect).toHaveBeenCalledOnce();
  });

  it("drops the connection when the server revokes experimental access", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    const capabilities = mockCapabilities(true);
    showPage();
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1));
    const socket = socketFactory.mock.results[0].value as ReturnType<typeof mockSocket>;
    capabilities.mockResolvedValue({ data: { data: { enabled: false } } });
    act(() => socket.receive("disconnect", "io server disconnect"));
    expect(await screen.findByText("Unavailable")).toBeInTheDocument();
    expect(socket.disconnect).toHaveBeenCalledOnce();
    expect(socketFactory).toHaveBeenCalledTimes(1);
  });

  it.each(["light", "dark"] as const)("uses the app theme tokens in %s mode", async (theme) => {
    useThemeStore.getState().setTheme(theme);
    useAuthStore.getState().setSession(first, "first-token");
    mockCapabilities(false);
    showPage();
    expect(await screen.findByText("Unavailable")).toBeInTheDocument();
    expect(screen.getByRole("main")).toHaveClass("bg-background", "text-foreground");
    expect(document.documentElement.classList.contains("dark")).toBe(theme === "dark");
  });

  it("shows community loading, empty and error states", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    let finish!: (value: ReturnType<typeof page>) => void;
    const pending = new Promise<ReturnType<typeof page>>((resolve) => { finish = resolve; });
    const api = vi.spyOn(apiClient, "get").mockImplementation(async (url) =>
      url.endsWith("/capabilities") ? response({ enabled: true }) : pending
    );
    const { unmount } = showPage();
    expect(await screen.findByText("Loading communities…")).toBeInTheDocument();
    act(() => finish(page([])));
    expect(await screen.findByText("No accessible communities.")).toBeInTheDocument();
    unmount();
    api.mockImplementation(async (url) => {
      if (url.endsWith("/capabilities")) return response({ enabled: true });
      throw new Error("offline");
    });
    showPage();
    expect(await screen.findByText("Could not load communities.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry communities" })).toBeInTheDocument();
  });

  it("opens a read-only workspace and cleans up the old room on group switch and logout", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    mockWorkspace(undefined, [savedGroupMessage("A saved class discussion")]);
    showPage();
    const communityButton = await screen.findByRole("button", { name: /Private studies/ });
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1));
    const socket = connectWorkspace();
    fireEvent.click(communityButton);
    fireEvent.click(await screen.findByRole("button", { name: "Algorithms" }));
    const workspace = within(screen.getByRole("region", { name: "Group workspace" }));
    expect(await workspace.findByText("Compare sorting algorithms")).toBeInTheDocument();
    expect(workspace.getByText("Read-only")).toBeInTheDocument();
    expect(await workspace.findByText("A saved class discussion")).toBeInTheDocument();
    expect(workspace.getByText("Java Classmate")).toBeInTheDocument();
    expect(workspace.queryByRole("textbox", { name: "Message" })).not.toBeInTheDocument();
    await waitFor(() => expect(socket.emitWithAck).toHaveBeenCalledWith("group:subscribe", {
      communityId: community.id, groupId: groups[0].id
    }));
    await waitFor(() => expect(socket.emitWithAck).toHaveBeenCalledWith("conversation:subscribe", {
      conversationId: "conversation-first-group"
    }));
    fireEvent.click(screen.getByRole("button", { name: "Databases" }));
    expect(socket.emit).toHaveBeenCalledWith("group:unsubscribe", { communityId: community.id, groupId: groups[0].id });
    expect(socket.emit).toHaveBeenCalledWith("conversation:unsubscribe", { conversationId: "conversation-first-group" });
    expect(await workspace.findByText("Review indexes")).toBeInTheDocument();
    await waitFor(() => expect(socket.emitWithAck).toHaveBeenCalledWith("group:subscribe", {
      communityId: community.id, groupId: groups[1].id
    }));
    act(() => useAuthStore.getState().clearSession());
    expect(await screen.findByText("Login screen")).toBeInTheDocument();
    expect(socket.disconnect).toHaveBeenCalled();
    expect(socket.off).toHaveBeenCalledWith("group:access-changed", expect.any(Function));
  });

  it("hides denied group details and does not subscribe", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    mockWorkspace(async () => {
      throw Object.assign(new AxiosError("Forbidden"), { response: { status: 403 } });
    });
    showPage();
    fireEvent.click(await screen.findByRole("button", { name: /Private studies/ }));
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1));
    const socket = connectWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: "Algorithms" }));
    expect(await screen.findByText("This group is no longer available to your account.")).toBeInTheDocument();
    expect(screen.queryByText("Compare sorting algorithms")).not.toBeInTheDocument();
    expect(socket.emitWithAck).not.toHaveBeenCalled();
  });

  it("hides the selected group after socket revocation", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    mockWorkspace();
    showPage();
    fireEvent.click(await screen.findByRole("button", { name: /Private studies/ }));
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1));
    const socket = connectWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: "Algorithms" }));
    expect(await screen.findByText("Group subscription: Connected")).toBeInTheDocument();
    act(() => socket.receive("group:access-changed", { communityId: community.id, groupId: groups[0].id, allowed: false }));
    expect(screen.getByText("This group is no longer available to your account.")).toBeInTheDocument();
    expect(screen.queryByText("Compare sorting algorithms")).not.toBeInTheDocument();
  });

  it("keeps rejected group drafts, retries with the same key, and saves an edited draft with Enter", async () => {
    useThemeStore.getState().setTheme("light");
    useAuthStore.getState().setSession(first, "first-token");
    mockWorkspace(async () => response({ membershipRole: "MEMBER", permissions: { ...permissions, canPost: true } }));
    showPage();
    fireEvent.click(await screen.findByRole("button", { name: /Private studies/ }));
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1));
    const socket = connectWorkspace();
    socket.emitWithAck.mockImplementation(async (event, payload) => {
      if (event !== "message:send") return { ok: true };
      return payload.text === "Let's watch a movie!" ? { ok: false, code: "ACADEMIC_POLICY_BLOCKED" }
        : { ok: true, message: savedGroupMessage(payload.text, first._id, payload.clientMessageId) };
    });
    fireEvent.click(await screen.findByRole("button", { name: "Algorithms" }));
    const composer = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(composer, { target: { value: "Let's watch a movie!" } });
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: true });
    expect(socket.emitWithAck.mock.calls.filter(([event]) => event === "message:send")).toHaveLength(0);
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(await screen.findByText(/appears off-topic/)).toBeInTheDocument();
    expect(composer).toHaveValue("Let's watch a movie!");
    fireEvent.click(screen.getByRole("button", { name: "Retry message" }));
    await waitFor(() => expect(socket.emitWithAck.mock.calls.filter(([event]) => event === "message:send")).toHaveLength(2));
    const attempts = socket.emitWithAck.mock.calls.filter(([event]) => event === "message:send");
    expect(attempts[0]?.[1]).toEqual(attempts[1]?.[1]);
    await screen.findByText(/appears off-topic/);
    fireEvent.change(composer, { target: { value: "How do Java collections work?" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(await screen.findByText(/Saved$/)).toBeInTheDocument();
    expect(composer).toHaveValue("");
    expect(screen.getAllByText("How do Java collections work?")).toHaveLength(1);
    expect(document.documentElement).not.toHaveClass("dark");
  });

  it("recovers and deduplicates group messages after reconnect, then clears them on account switch", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    const api = mockWorkspace();
    const read = api.getMockImplementation()!;
    let missed = false;
    api.mockImplementation(async (url, config) => {
      const cursor = (config?.params as { cursor?: string } | undefined)?.cursor;
      if (url === prefix && useAuthStore.getState().user?._id === second._id) return page([]);
      if (url.endsWith("/changes") && missed && cursor === "after.0") {
        return response({ items: [savedGroupMessage("<script>Saved offline</script>")], hasMore: false, syncCursor: "after.1" });
      }
      if (url.endsWith("/changes")) return response({ items: [], hasMore: false, syncCursor: cursor });
      return read(url, config);
    });
    showPage();
    fireEvent.click(await screen.findByRole("button", { name: /Private studies/ }));
    await waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(1));
    const socket = connectWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: "Algorithms" }));
    expect(await screen.findByText("No messages yet.")).toBeInTheDocument();
    act(() => socket.receive("disconnect", "transport close"));
    missed = true;
    act(() => socket.receive("connect"));
    expect(await screen.findByText("<script>Saved offline</script>")).toBeInTheDocument();
    act(() => {
      socket.receive("conversation:changed", { conversationId: "conversation-first-group", sequence: 1 });
      socket.receive("conversation:changed", { conversationId: "conversation-first-group", sequence: 1 });
    });
    await waitFor(() => expect(api).toHaveBeenCalledWith(expect.stringMatching(/\/changes$/),
      expect.objectContaining({ params: { cursor: "after.1" } })));
    expect(screen.getAllByText("<script>Saved offline</script>")).toHaveLength(1);
    expect(screen.getByRole("list", { name: "Messages" }).querySelector("script")).toBeNull();
    act(() => useAuthStore.getState().setSession(second, "second-token"));
    expect(await screen.findByText("No accessible communities.")).toBeInTheDocument();
    expect(screen.queryByText("<script>Saved offline</script>")).not.toBeInTheDocument();
  });

  it("does not show a previous account's delayed community response", async () => {
    useAuthStore.getState().setSession(first, "first-token");
    let complete!: (value: ReturnType<typeof page>) => void;
    const oldRequest = new Promise<ReturnType<typeof page>>((resolve) => { complete = resolve; });
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.endsWith("/capabilities")) return response({ enabled: true });
      return useAuthStore.getState().user?._id === first._id ? oldRequest : page([]);
    });
    showPage();
    expect(await screen.findByText("Loading communities…")).toBeInTheDocument();
    act(() => useAuthStore.getState().setSession(second, "second-token"));
    expect(await screen.findByText("No accessible communities.")).toBeInTheDocument();
    await act(async () => complete(page([community])));
    expect(screen.queryByText("Private studies")).not.toBeInTheDocument();
  });
});
