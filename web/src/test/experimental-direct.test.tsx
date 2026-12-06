import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Socket } from "socket.io-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationView } from "../features/experimental-chat/ConversationView";
import { ChatDrafts } from "../features/experimental-chat/chat-drafts";
import { DirectWorkspace } from "../features/experimental-chat/DirectWorkspace";
import { directApi, type DirectMessage } from "../features/experimental-chat/direct-api";
import { attachmentApi, type ChatAttachment } from "../features/experimental-chat/attachment-api";
import { useThemeStore } from "../store/theme.store";

const alice = "aaaaaaaaaaaaaaaaaaaaaaaa";
const bob = "bbbbbbbbbbbbbbbbbbbbbbbb";
const conversation = {
  id: "cccccccccccccccccccccccc", peer: { id: bob, name: "Bob Tester" },
  lastActivityAt: "2026-11-12T09:00:00Z", lastSequence: 0, preview: ""
};
const syncCursor = (seq: number) => `after.${conversation.id}.${seq}`;
const mutCursor = (seq: number) => `mut.${conversation.id}.${seq}`;

function message(sequence: number, text: string, senderId = bob, clientMessageId?: string): DirectMessage {
  return {
    id: `saved-${sequence}`, conversationId: conversation.id, senderId, clientMessageId, text,
    sequence, revision: 1, createdAt: "2026-11-12T09:00:00Z"
  };
}

function setup() {
  const list = vi.spyOn(directApi, "list").mockResolvedValue({ items: [conversation], nextCursor: null, writesAvailable: true });
  const history = vi.spyOn(directApi, "history").mockResolvedValue({ items: [], nextCursor: null, syncCursor: syncCursor(0) });
  const changes = vi.spyOn(directApi, "changes").mockImplementation(async (_id, _signal, cursor) => ({ items: [], syncCursor: cursor, hasMore: false }));
  const send = vi.spyOn(directApi, "send");
  return { list, history, changes, send };
}

function socketFixture() {
  const listeners = new Map<string, (payload: { conversationId: string; sequence?: number }) => void>();
  const emitWithAck = vi.fn().mockResolvedValue({ ok: true });
  const socket = {
    connected: true,
    on: vi.fn((event: string, callback: (payload: { conversationId: string }) => void) => listeners.set(event, callback)),
    off: vi.fn((event: string) => listeners.delete(event)),
    emit: vi.fn(),
    timeout: vi.fn(() => ({ emitWithAck }))
  };
  return { socket: socket as unknown as Socket, emitWithAck, emit: socket.emit, receive: (event: string, sequence?: number,
    extra?: Record<string, unknown>) => listeners.get(event)?.({ conversationId: conversation.id, sequence, ...extra }) };
}

function mount(socket?: Socket) {
  const client = new QueryClient();
  const view = (accountId: string, active?: Socket) => (
    <QueryClientProvider client={client}>
      <DirectWorkspace key={accountId} accountId={accountId} socket={active} />
    </QueryClientProvider>
  );
  const result = render(view(alice, socket));
  return { ...result, update: (accountId: string, active?: Socket) => result.rerender(view(accountId, active)) };
}

async function open() {
  fireEvent.click(await screen.findByRole("button", { name: /Bob Tester/ }));
  const workspace = within(screen.getByRole("region", { name: "Direct message workspace" }));
  await workspace.findByRole("textbox", { name: "Message" });
  return workspace;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useThemeStore.getState().setTheme("dark");
});

describe("experimental direct workspace", () => {
  it("previews files locally, reports upload progress, and retries a failed attachment send without re-uploading", async () => {
    const { send } = setup();
    const { URL: NativeUrl } = globalThis;
    const revoke = vi.fn();
    vi.stubGlobal("URL", class extends NativeUrl {
      static createObjectURL() { return "blob:local-preview"; }
      static revokeObjectURL = revoke;
    });
    const image: ChatAttachment = { id: "photo-id", fileName: "Photo.png", size: 10, mime: "image/png", category: "image" };
    let stage!: (file: ChatAttachment) => void;
    let progress!: (percent: number) => void;
    const upload = vi.spyOn(attachmentApi, "upload").mockImplementation((_id, _key, _file, _signal, report) => {
      progress = report;
      return new Promise((resolve) => { stage = resolve; });
    });
    send.mockRejectedValueOnce(new Error("Offline")).mockImplementation(async (_id, draft) =>
      ({ ...message(1, draft.text, alice, draft.clientMessageId), attachments: [image] }));
    mount();
    const workspace = await open();
    const selected = new File(["test bytes"], "Photo.png", { type: "image/png" });
    fireEvent.change(workspace.getByLabelText("Attach images"), { target: { files: [selected] } });
    expect(await workspace.findByRole("img", { name: "Preview of Photo.png" })).toBeInTheDocument();
    act(() => progress(48));
    expect(workspace.getByRole("progressbar")).toHaveValue(48);
    expect(workspace.getByRole("button", { name: "Send" })).toBeDisabled();
    act(() => stage(image));
    expect(await workspace.findByText("Ready to send")).toBeInTheDocument();
    fireEvent.click(workspace.getByRole("button", { name: "Send" }));
    expect(await workspace.findByText("Failed")).toBeInTheDocument();
    expect(workspace.getByRole("img", { name: "Preview of Photo.png" })).toBeInTheDocument();
    fireEvent.click(workspace.getByRole("button", { name: "Retry message" }));
    expect(await workspace.findByRole("button", { name: "Download Photo.png" })).toBeInTheDocument();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1]).toEqual(send.mock.calls[1]?.[1]);
    expect(send.mock.calls[0]?.[1]).toMatchObject({ text: "", attachmentIds: [image.id] });
    expect(revoke).toHaveBeenCalledWith("blob:local-preview");
  });

  it("cancels an upload, retains the chosen document on failure, and aborts pending work at account switch", async () => {
    const { list } = setup();
    const pending = new Promise<ChatAttachment>(() => {});
    const upload = vi.spyOn(attachmentApi, "upload").mockReturnValueOnce(pending)
      .mockRejectedValueOnce(new Error("Offline")).mockReturnValueOnce(pending);
    const cancel = vi.spyOn(attachmentApi, "cancel").mockResolvedValue(undefined);
    const view = mount();
    const workspace = await open();
    const file = new File(["Notes"], "Notes.txt", { type: "text/plain" });
    fireEvent.change(workspace.getByLabelText("Attach documents"), { target: { files: [file] } });
    fireEvent.click(workspace.getByRole("button", { name: "Cancel upload" }));
    expect(upload.mock.calls[0]?.[3].aborted).toBe(true);
    expect(cancel).toHaveBeenCalledWith(conversation.id, upload.mock.calls[0]?.[1]);
    fireEvent.click(workspace.getByRole("button", { name: "Retry upload" }));
    expect(await workspace.findByRole("alert")).toHaveTextContent("The upload did not finish.");
    expect(workspace.getByText("Notes.txt")).toBeInTheDocument();
    expect(upload.mock.calls[1]?.[1]).not.toBe(upload.mock.calls[0]?.[1]);
    fireEvent.click(workspace.getByRole("button", { name: "Retry upload" }));
    expect(upload.mock.calls[2]?.[1]).toBe(upload.mock.calls[1]?.[1]);
    list.mockResolvedValue({ items: [], nextCursor: null, writesAvailable: true });
    view.update(bob);
    expect(await screen.findByText("No direct conversations yet.")).toBeInTheDocument();
    expect(upload.mock.calls[2]?.[3].aborted).toBe(true);
    expect(screen.queryByText("Notes.txt")).not.toBeInTheDocument();
  });

  it("recovers a received attachment, rechecks access on download, and removes its controls on deletion", async () => {
    const { changes, history } = setup();
    history.mockResolvedValue({ items: [], nextCursor: null, syncCursor: syncCursor(0), mutationCursor: mutCursor(0) });
    const doc: ChatAttachment = { id: "pdf-id", fileName: "Lecture.pdf", category: "document", size: 50, mime: "application/pdf" };
    const item = { ...message(1, ""), attachments: [doc] };
    const view = mount();
    const workspace = await open();
    const transport = socketFixture();
    const fetch = vi.spyOn(attachmentApi, "fetch").mockRejectedValueOnce(new Error("revoked"));
    changes.mockResolvedValue({ items: [item], syncCursor: mutCursor(1), hasMore: false });
    view.update(alice, transport.socket);
    fireEvent.click(await workspace.findByRole("button", { name: "Download Lecture.pdf" }));
    expect(await workspace.findByRole("alert")).toHaveTextContent("This attachment could not be opened");
    expect(fetch).toHaveBeenCalledWith(conversation.id, doc.id, expect.any(AbortSignal));
    changes.mockResolvedValue({ items: [{ ...item, revision: 2, deletedAt: item.createdAt, attachments: [] }],
      syncCursor: mutCursor(2), hasMore: false });
    act(() => transport.receive("conversation:changed", 2));
    expect(await workspace.findByText("This message was deleted.")).toBeInTheDocument();
    expect(workspace.queryByRole("button", { name: "Download Lecture.pdf" })).not.toBeInTheDocument();
    changes.mockResolvedValue({ items: [{ ...item, revision: 2 }], syncCursor: mutCursor(3), hasMore: false });
    act(() => transport.receive("conversation:changed", 3));
    await waitFor(() => expect(changes).toHaveBeenCalledWith(conversation.id, expect.any(AbortSignal), mutCursor(2)));
    expect(workspace.getByText("This message was deleted.")).toBeInTheDocument();
    expect(workspace.queryByRole("button", { name: "Download Lecture.pdf" })).not.toBeInTheDocument();
  });

  it("loads private images and voice playback on demand and saves downloads through an object URL", async () => {
    const { history } = setup();
    const { URL: NativeUrl } = globalThis;
    let fileCount = 0;
    const revoke = vi.fn();
    vi.stubGlobal("URL", class extends NativeUrl {
      static createObjectURL() { return `blob:file-${++fileCount}`; }
      static revokeObjectURL = revoke;
    });
    const image: ChatAttachment = { id: "image-id", fileName: "Diagram.png", size: 4, mime: "image/png", category: "image" };
    const voice: ChatAttachment = { id: "voice-id", fileName: "Voice note.wav", size: 12, mime: "audio/wav", category: "voice", durationMs: 1000 };
    history.mockResolvedValue({ items: [{ ...message(1, ""), attachments: [image, voice] }], nextCursor: null, syncCursor: syncCursor(1) });
    const fetch = vi.spyOn(attachmentApi, "fetch").mockImplementation(async (_id, fileId) =>
      new Blob(["data"], { type: fileId === image.id ? "image/png" : "audio/wav" }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    mount();
    const workspace = await open();
    fireEvent.click(workspace.getByRole("button", { name: "Open image Diagram.png" }));
    const viewer = await screen.findByRole("dialog", { name: "Diagram.png" });
    expect(within(viewer).getByRole("img", { name: "Diagram.png" })).toBeInTheDocument();
    fireEvent.click(within(viewer).getByRole("button", { name: "Close image" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Diagram.png" })).not.toBeInTheDocument());
    fireEvent.click(workspace.getByRole("button", { name: "Load voice note Voice note.wav" }));
    expect(await workspace.findByLabelText("Voice note.wav")).toHaveAttribute("controls");
    expect(fetch).toHaveBeenCalledWith(conversation.id, voice.id, expect.any(AbortSignal));
    fireEvent.click(workspace.getByRole("button", { name: "Close playback" }));
    expect(workspace.queryByLabelText("Voice note.wav")).not.toBeInTheDocument();
    fireEvent.click(workspace.getByRole("button", { name: "Download Diagram.png" }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(click.mock.contexts[0]).toHaveProperty("download", "Diagram.png");
    expect(revoke).toHaveBeenCalledWith("blob:file-1");
  });

  it("loads and opens a conversation by an eligible peer ID", async () => {
    const { list } = setup();
    let finish!: (value: Awaited<ReturnType<typeof directApi.list>>) => void;
    list.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const start = vi.spyOn(directApi, "start").mockResolvedValue(conversation);
    mount();
    expect(screen.getByText("Loading direct conversations…")).toBeInTheDocument();
    act(() => finish({ items: [], nextCursor: null, writesAvailable: true }));
    fireEvent.change(await screen.findByLabelText(/Peer’s StudyConnect user ID/), { target: { value: bob } });
    fireEvent.click(screen.getByRole("button", { name: "Start conversation" }));
    expect(await screen.findByRole("textbox", { name: "Message" })).toBeInTheDocument();
    expect(start).toHaveBeenCalledWith(bob, expect.any(AbortSignal));
  });

  it("shows optimistic sending and replaces it with one saved bubble after the socket acknowledgement", async () => {
    setup();
    const transport = socketFixture();
    let resolveSend!: (result: { ok: true; message: DirectMessage }) => void;
    transport.emitWithAck.mockImplementation((event, payload) => {
      if (event !== "message:send") return Promise.resolve({ ok: true });
      return new Promise((resolve) => {
        resolveSend = () => resolve({ ok: true, message: message(1, payload.text, alice, payload.clientMessageId) });
      });
    });
    mount(transport.socket);
    const workspace = await open();
    const composer = workspace.getByLabelText("Message");
    fireEvent.change(composer, { target: { value: "Saved later" } });
    fireEvent.click(workspace.getByRole("button", { name: "Send" }));
    expect(workspace.getByText("Sending")).toBeInTheDocument();
    expect(workspace.getByRole("button", { name: "Send" })).toBeDisabled();
    act(() => resolveSend({ ok: true, message: message(1, "Saved later") }));
    expect(await workspace.findByText(/Saved$/)).toBeInTheDocument();
    expect(workspace.getAllByText("Saved later")).toHaveLength(1);
    expect(composer).toHaveValue("");
  });

  it("keeps failed text and retries with the same key using the HTTP fallback", async () => {
    const { send } = setup();
    send.mockRejectedValueOnce(new Error("Offline")).mockImplementation(async (_id, data) =>
      message(1, data.text, alice, data.clientMessageId));
    mount();
    const workspace = await open();
    const composer = workspace.getByLabelText("Message");
    fireEvent.change(composer, { target: { value: "Retry me" } });
    fireEvent.click(workspace.getByRole("button", { name: "Send" }));
    expect(await workspace.findByText("Failed")).toBeInTheDocument();
    expect(composer).toHaveValue("Retry me");
    fireEvent.click(workspace.getByRole("button", { name: "Retry message" }));
    expect(await workspace.findByText(/Saved$/)).toBeInTheDocument();
    expect(send.mock.calls[0]?.[1]).toEqual(send.mock.calls[1]?.[1]);
    expect(workspace.getAllByText("Retry me")).toHaveLength(1);
  });

  it("loads a pending send that committed before refresh without automatically sending it again", async () => {
    const { send, history } = setup();
    send.mockImplementation(() => new Promise(() => {}));
    const firstMount = mount();
    const workspace = await open();
    fireEvent.change(workspace.getByLabelText("Message"), { target: { value: "Committed before refresh" } });
    fireEvent.click(workspace.getByRole("button", { name: "Send" }));
    expect(workspace.getByText("Sending")).toBeInTheDocument();
    const [, pending, signal] = send.mock.calls[0]!;
    firstMount.unmount();
    expect(signal.aborted).toBe(true);
    history.mockResolvedValue({ items: [message(1, pending.text, alice, pending.clientMessageId)], nextCursor: null,
      syncCursor: syncCursor(1), mutationCursor: mutCursor(1) });
    mount();
    const restored = await open();
    expect(restored.getAllByText("Committed before refresh")).toHaveLength(1);
    expect(restored.queryByText("Sending")).not.toBeInTheDocument();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("loads older messages and recovers missed messages on reconnect without duplicating reordered hints", async () => {
    const { history, changes } = setup();
    const older = `before.${conversation.id}.2`;
    history.mockImplementation(async (_id, _signal, cursor) => cursor === older
      ? { items: [message(1, "Older message")], nextCursor: null, syncCursor: syncCursor(2) }
      : { items: [message(2, "Already saved")], nextCursor: older, syncCursor: syncCursor(2) });
    const result = mount();
    const workspace = await open();
    fireEvent.click(workspace.getByRole("button", { name: "Older messages" }));
    expect(await workspace.findByText("Older message")).toBeInTheDocument();
    changes.mockImplementation(async (_id, _signal, cursor) => cursor === syncCursor(2)
      ? { items: [message(3, "<script>Missed while offline</script>")], syncCursor: syncCursor(3), hasMore: false }
      : { items: [], syncCursor: cursor, hasMore: false });
    const transport = socketFixture();
    result.update(alice, transport.socket);
    expect(await workspace.findByText("<script>Missed while offline</script>")).toBeInTheDocument();
    act(() => {
      transport.receive("conversation:changed", 3);
      transport.receive("conversation:changed", 2);
    });
    await waitFor(() => expect(changes).toHaveBeenCalledWith(conversation.id, expect.any(AbortSignal), syncCursor(3)));
    expect(workspace.getAllByText("<script>Missed while offline</script>")).toHaveLength(1);
    expect(workspace.getByRole("list", { name: "Messages" }).querySelector("script")).toBeNull();
  });

  it("backs off after a recovery failure even when duplicate hints arrive", async () => {
    const { changes } = setup();
    const transport = socketFixture();
    mount(transport.socket);
    const workspace = await open();
    await waitFor(() => expect(changes).toHaveBeenCalled());
    changes.mockClear();
    changes.mockRejectedValueOnce(new Error("temporary network interruption"));
    changes.mockResolvedValue({ items: [message(1, "Saved during the interruption")], syncCursor: syncCursor(1), hasMore: false });
    act(() => {
      for (let i = 0; i < 8; i++) transport.receive("conversation:changed", i);
    });
    expect(await workspace.findByText(/Could not sync messages/)).toBeInTheDocument();
    act(() => transport.receive("conversation:changed", 2));
    expect(changes).toHaveBeenCalledTimes(1);
    expect(await workspace.findByText("Saved during the interruption", {}, { timeout: 3_500 })).toBeInTheDocument();
    expect(workspace.getAllByText("Saved during the interruption")).toHaveLength(1);
  });

  it("re-snapshots an invalid cursor once and does not loop if the replacement cursor also fails", async () => {
    const { history, changes } = setup();
    history.mockResolvedValue({ items: [message(1, "Current snapshot")], nextCursor: null, syncCursor: syncCursor(1), mutationCursor: mutCursor(1) });
    changes.mockRejectedValue({ code: "CHAT_RESYNC_REQUIRED" });
    const transport = socketFixture();
    mount(transport.socket);
    const workspace = await open();
    expect(await workspace.findByText(/Could not sync messages/)).toBeInTheDocument();
    expect(history).toHaveBeenCalledTimes(2);
    act(() => transport.receive("conversation:changed", 5));
    expect(history).toHaveBeenCalledTimes(2);
    expect(workspace.getAllByText("Current snapshot")).toHaveLength(1);
  });

  it("removes message content on revocation and keeps old account state out of the next account", async () => {
    const { list, history } = setup();
    history.mockResolvedValue({ items: [message(1, "Private content")], nextCursor: null, syncCursor: syncCursor(1) });
    const transport = socketFixture();
    const result = mount(transport.socket);
    const workspace = await open();
    expect(workspace.getByText("Private content")).toBeInTheDocument();
    await waitFor(() => expect(transport.emitWithAck).toHaveBeenCalledWith("conversation:subscribe", { conversationId: conversation.id }));
    act(() => transport.receive("conversation:accessRevoked"));
    expect(workspace.getByText("This conversation is no longer available to your account.")).toBeInTheDocument();
    expect(workspace.queryByText("Private content")).not.toBeInTheDocument();
    expect(transport.emit).toHaveBeenCalledWith("conversation:unsubscribe", { conversationId: conversation.id });
    list.mockResolvedValue({ items: [], nextCursor: null, writesAvailable: true });
    result.update(bob);
    expect(await screen.findByText("No direct conversations yet.")).toBeInTheDocument();
    expect(screen.queryByText("Private content")).not.toBeInTheDocument();
  });

  it("sends a quoted reply, opens a thread and recovers thread messages without adding them to the timeline", async () => {
    const { history, changes, send } = setup();
    const parent = message(1, "Thread root");
    history.mockResolvedValue({ items: [parent], nextCursor: null, syncCursor: syncCursor(1), mutationCursor: mutCursor(1) });
    send.mockImplementation(async (_id, data) => ({ ...message(2, data.text, alice, data.clientMessageId),
      replyToMessageId: data.replyToMessageId }));
    vi.spyOn(directApi, "thread").mockResolvedValue({ root: parent, items: [], nextCursor: null, lastSequence: 2 });
    const view = mount();
    const workspace = await open();
    fireEvent.click(workspace.getByRole("button", { name: "Reply" }));
    expect(workspace.getByText("Replying to Thread root")).toBeInTheDocument();
    fireEvent.change(workspace.getByRole("textbox", { name: "Message" }), { target: { value: "My quote" } });
    fireEvent.click(workspace.getByRole("button", { name: "Send" }));
    expect(await workspace.findByText("My quote")).toBeInTheDocument();
    expect(send).toHaveBeenCalledWith(conversation.id, expect.objectContaining({ replyToMessageId: parent.id }), expect.any(AbortSignal));
    const row = workspace.getByText("My quote").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Thread root" }));
    expect(workspace.getByText("Thread root", { selector: "p" }).closest("li")).toHaveFocus();
    const parentRow = within(workspace.getByText("Thread root", { selector: "p" }).closest("li")!);
    fireEvent.click(parentRow.getByRole("button", { name: "Thread" }));
    const thread = within(workspace.getByRole("region", { name: "Message thread" }));
    expect(await thread.findByText("No thread replies yet.")).toBeInTheDocument();
    const transport = socketFixture();
    changes.mockResolvedValue({ items: [
      { ...parent, revision: 2, threadReplyCount: 1 }, { ...message(3, "Missed thread reply"), threadRootId: parent.id }
    ], syncCursor: mutCursor(3), hasMore: false });
    view.update(alice, transport.socket);
    expect(await thread.findByText("Missed thread reply")).toBeInTheDocument();
    expect(within(workspace.getByRole("list", { name: "Messages" })).queryByText("Missed thread reply")).not.toBeInTheDocument();
    fireEvent.change(workspace.getByRole("textbox", { name: "Thread reply" }), { target: { value: "Draft for thread only" } });
    fireEvent.click(thread.getByRole("button", { name: "Close thread" }));
    expect(workspace.queryByText("Missed thread reply")).not.toBeInTheDocument();
    expect(workspace.getByRole("textbox", { name: "Message" })).toHaveValue("");
    fireEvent.click(parentRow.getByRole("button", { name: "Thread (1)" }));
    expect(await workspace.findByRole("textbox", { name: "Thread reply" })).toHaveValue("Draft for thread only");
  });

  it("keeps an unsuccessful edit draft and applies persisted reactions, receipts and tombstones", async () => {
    const { history, changes } = setup();
    const own = message(1, "Before edit", alice);
    history.mockResolvedValue({ items: [own], nextCursor: null, syncCursor: syncCursor(1), mutationCursor: mutCursor(1) });
    const changed = { ...own, text: "After edit", revision: 2, editedAt: own.createdAt };
    const edit = vi.spyOn(directApi, "edit").mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(changed);
    const react = vi.spyOn(directApi, "react").mockImplementation(async () => {
      changes.mockResolvedValue({ items: [{ ...changed, revision: 3, reactions: [{ emoji: "👍", count: 1, mine: true }] }],
        syncCursor: mutCursor(3), hasMore: false, readState: { own: 0, peer: 1 } });
    });
    vi.spyOn(directApi, "remove").mockResolvedValue({ ...changed, text: "", deletedAt: own.createdAt, revision: 4 });
    const transport = socketFixture();
    mount(transport.socket);
    const workspace = await open();
    fireEvent.click(workspace.getByRole("button", { name: "Edit" }));
    const field = workspace.getByRole("textbox", { name: "Edit message text" });
    fireEvent.change(field, { target: { value: "After edit" } });
    fireEvent.click(workspace.getByRole("button", { name: "Save edit" }));
    await waitFor(() => expect(workspace.getByRole("button", { name: "Save edit" })).toBeEnabled());
    expect(field).toHaveValue("After edit");
    expect(workspace.getByText("Before edit")).toBeInTheDocument();
    fireEvent.click(workspace.getByRole("button", { name: "Save edit" }));
    expect(await workspace.findByText("After edit", { selector: "p" })).toBeInTheDocument();
    expect(edit).toHaveBeenCalledWith(conversation.id, own.id, "After edit", 1, expect.any(AbortSignal));
    fireEvent.click(workspace.getByRole("button", { name: "React" }));
    fireEvent.click(workspace.getByRole("button", { name: "👍" }));
    expect(await workspace.findByRole("button", { name: "👍 1" })).toHaveAttribute("aria-pressed", "true");
    expect(react).toHaveBeenCalledWith(conversation.id, own.id, "👍", true, expect.any(AbortSignal));
    expect(workspace.getByText(/Edited · Read$/)).toBeInTheDocument();
    fireEvent.click(workspace.getByRole("button", { name: "Delete" }));
    fireEvent.click(workspace.getByRole("button", { name: "Confirm delete" }));
    expect(await workspace.findByText("This message was deleted.")).toBeInTheDocument();
    act(() => transport.receive("conversation:changed", 3));
    await waitFor(() => expect(changes).toHaveBeenCalledWith(conversation.id, expect.any(AbortSignal), mutCursor(3)));
    expect(workspace.queryByText("After edit")).not.toBeInTheDocument();
    expect(workspace.queryByRole("button", { name: "👍 1" })).not.toBeInTheDocument();
  });

  it("shows only the selected conversation's typing hints and clears them after a stop or expiry", async () => {
    setup();
    const transport = socketFixture();
    mount(transport.socket);
    const workspace = await open();
    const hint = { userId: bob, active: true, expiresAt: Date.now() + 4_000 };
    act(() => transport.receive("typing:changed", undefined, { ...hint, conversationId: "another" }));
    expect(workspace.queryByText("Someone is typing…")).not.toBeInTheDocument();
    act(() => transport.receive("typing:changed", undefined, hint));
    expect(workspace.getByText("Someone is typing…")).toBeInTheDocument();
    act(() => transport.receive("typing:changed", undefined, { ...hint, active: false }));
    expect(workspace.queryByText("Someone is typing…")).not.toBeInTheDocument();
    act(() => transport.receive("typing:changed", undefined, { ...hint, expiresAt: Date.now() + 100 }));
    expect(workspace.getByText("Someone is typing…")).toBeInTheDocument();
    await waitFor(() => expect(workspace.queryByText("Someone is typing…")).not.toBeInTheDocument());
  });

  it("marks an incoming message read only after it is visible in a focused conversation", async () => {
    const { history } = setup();
    const incoming = message(1, "Visible only after scrolling");
    history.mockResolvedValue({ items: [incoming], nextCursor: null, syncCursor: syncCursor(1), mutationCursor: mutCursor(1) });
    const mark = vi.spyOn(directApi, "markRead").mockResolvedValue({ lastReadSequence: 1 });
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const observation = vi.fn();
    let onVisibility!: (entries: Partial<IntersectionObserverEntry>[]) => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(handler: typeof onVisibility) { onVisibility = handler; }
      observe = observation;
      disconnect() {}
    });
    mount();
    const workspace = await open();
    const target = workspace.getByText(incoming.text).closest("li")!;
    await waitFor(() => expect(observation).toHaveBeenCalledWith(target));
    expect(mark).not.toHaveBeenCalled();
    act(() => onVisibility([{ target, isIntersecting: true, intersectionRatio: 0.75 }]));
    expect(mark).not.toHaveBeenCalled();
    focus.mockReturnValue(true);
    fireEvent.focus(window);
    expect(await workspace.findByText(/Read up to here$/)).toBeInTheDocument();
    expect(mark).toHaveBeenCalledExactlyOnceWith(conversation.id, incoming.id, expect.any(AbortSignal));
  });

  it.each(["dark", "light"] as const)("uses themed controls and disables writes on unsupported storage in %s mode", async (theme) => {
    useThemeStore.getState().setTheme(theme);
    const { list } = setup();
    list.mockResolvedValue({ items: [conversation], nextCursor: null, writesAvailable: false });
    mount();
    const workspace = await open();
    expect(workspace.getByLabelText("Message")).toHaveClass("bg-background");
    expect(workspace.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(document.documentElement.classList.contains("dark")).toBe(theme === "dark");
  });
});


describe("professional conversation interactions", () => {
  function mountProfessional(transport?: Socket, group?: { canPost: boolean; canModerate?: boolean; refreshAccess: () => void }) {
    const client = new QueryClient();
    const drafts = new Map<string, Record<string, string>>();
    const view = (id: string | null) => (
      <QueryClientProvider client={client}>
        <ChatDrafts.Provider key={id} value={drafts}>
          {id && <ConversationView accountId={id} conversationId={conversation.id} writesAvailable group={group}
            socket={transport} details={{ name: "Study chat", context: "Review" }} />}
        </ChatDrafts.Provider>
      </QueryClientProvider>
    );
    const result = render(view(alice));
    return { ...result, drafts, reopen: () => { result.rerender(view(null)); result.rerender(view(alice)); } };
  }

  it("groups nearby messages by sender and day while rendering message text literally", async () => {
    const { history } = setup();
    const now = new Date();
    now.setHours(14, 0, 0, 0);
    const today = now.toISOString();
    now.setDate(now.getDate() - 1);
    const yesterday = now.toISOString();
    const item = { ...message(2, "line one\n<script>line two</script>"), createdAt: today, sender: { id: bob, name: "Bob Tester" } };
    history.mockResolvedValue({ items: [
      { ...message(1, "Yesterday's notes"), createdAt: yesterday },
      item, { ...item, id: "close", sequence: 3, text: "Same sender" },
      { ...message(4, "My message", alice), createdAt: today }
    ], nextCursor: null, syncCursor: syncCursor(4) });
    const { container } = mountProfessional(undefined, { canPost: true, refreshAccess: vi.fn() });
    const timeline = within(await screen.findByRole("list", { name: "Messages" }));
    expect(timeline.getByText("Yesterday")).toBeInTheDocument();
    expect(timeline.getByText("Today")).toBeInTheDocument();
    expect(timeline.getByText("Same sender").closest("li")).toHaveAttribute("data-grouped", "true");
    expect(timeline.getByText("My message").closest("li")).toHaveAttribute("data-own", "true");
    expect(timeline.getByText(/<script>line two/)).toBeInTheDocument();
    expect(container.querySelector("script")).toBeNull();
  });

  it("restores unsent text after navigation and clears cached drafts after access loss", async () => {
    const { history, changes } = setup();
    history.mockResolvedValue({ items: [message(1, "Private conversation")], nextCursor: null, syncCursor: syncCursor(1), mutationCursor: mutCursor(1) });
    const transport = socketFixture();
    const { drafts, reopen } = mountProfessional(transport.socket);
    fireEvent.change(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "Unsent notes" } });
    reopen();
    expect(await screen.findByRole("textbox", { name: "Message" })).toHaveValue("Unsent notes");
    changes.mockRejectedValue(Object.assign(new Error("access denied"), { isAxiosError: true, response: { status: 403 } }));
    act(() => transport.receive("conversation:changed", 2));
    expect(await screen.findByText("Conversation unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Private conversation")).not.toBeInTheDocument();
    expect(drafts.has(conversation.id)).toBe(false);
  });

  it("anchors an older-history prepend and lets readers return to the latest message", async () => {
    const { history, changes } = setup();
    const transport = socketFixture();
    let scrollHeight = 900;
    history.mockResolvedValueOnce({ items: [message(2, "Visible anchor")], nextCursor: "older", syncCursor: syncCursor(2), mutationCursor: mutCursor(2) })
      .mockResolvedValueOnce({ items: [message(1, "Older note")], nextCursor: null, syncCursor: syncCursor(2) });
    const { container } = mountProfessional(transport.socket);
    const anchor = (await screen.findByText("Visible anchor")).closest("li")!;
    const timeline = container.querySelector<HTMLElement>(".chat-timeline")!;
    Object.defineProperties(timeline, { clientHeight: { value: 240 }, scrollHeight: { get: () => scrollHeight } });
    const rect = (top: number) => ({ top, bottom: top + 50 } as DOMRect);
    vi.spyOn(timeline, "getBoundingClientRect").mockReturnValue(rect(0));
    vi.spyOn(anchor, "getBoundingClientRect").mockImplementation(() => rect(screen.queryByText("Older note") ? 140 : 40));
    timeline.scrollTop = 120;
    fireEvent.scroll(timeline);
    fireEvent.click(screen.getByRole("button", { name: "Older messages" }));
    expect(await screen.findByText("Older note")).toBeInTheDocument();
    expect(timeline.scrollTop).toBe(220);
    changes.mockResolvedValue({ items: [message(3, "Arrived while reading history")], syncCursor: mutCursor(3), hasMore: false });
    act(() => transport.receive("conversation:changed", 3));
    expect(await screen.findByText("Arrived while reading history")).toBeInTheDocument();
    expect(timeline.scrollTop).toBe(220);
    fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
    expect(timeline.scrollTop).toBe(900);
    scrollHeight = 1050;
    changes.mockResolvedValue({ items: [message(4, "Arrived after jumping")], syncCursor: mutCursor(4), hasMore: false });
    act(() => transport.receive("conversation:changed", 4));
    expect(await screen.findByText("Arrived after jumping")).toBeInTheDocument();
    expect(timeline.scrollTop).toBe(1050);
  });

  it("keeps group multiline input and IME composition separate from sending", async () => {
    const { send } = setup();
    send.mockImplementation(async (_id, draft) => message(1, draft.text, alice, draft.clientMessageId));
    mountProfessional(undefined, { canPost: true, refreshAccess: vi.fn() });
    const field = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(field, { target: { value: "First line\nSecond line" } });
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(field, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[1].text).toBe("First line\nSecond line");
  });
});
