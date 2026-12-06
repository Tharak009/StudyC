import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Channel as StreamChannel } from "stream-chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StreamMessageComposer } from "../components/chat/StreamMessageComposer";

vi.mock("../components/chat/EmojiPickerPopover", () => ({ EmojiPickerPopover: () => null }));
vi.mock("../components/chat/media/AttachmentPreviewBar", () => ({
  AttachmentPreviewBar: ({ attachments }: { attachments: Array<{ file: File }> }) => (
    <div data-testid="pending-attachments">{attachments.map((item) => item.file.name).join(",")}</div>
  )
}));
vi.mock("../components/chat/VoiceMessageRecorder", () => ({ VoiceMessageRecorder: () => null }));
vi.mock("../components/chat/modals/CreatePollModal", () => ({ CreatePollModal: () => null }));
vi.mock("../components/chat/modals/StartStudySessionModal", () => ({ StartStudySessionModal: () => null }));

function createChannel(sendMessage: ReturnType<typeof vi.fn>) {
  return {
    id: "group-channel",
    cid: "messaging:group-channel",
    data: { communityId: "community-1", isStrictStudyMode: true },
    stopTyping: vi.fn().mockResolvedValue(undefined),
    keystroke: vi.fn().mockResolvedValue(undefined),
    sendMessage,
    getClient: vi.fn()
  } as unknown as StreamChannel;
}

describe("StreamMessageComposer server moderation feedback", () => {
  afterEach(cleanup);

  beforeEach(() => {
    localStorage.clear();
  });

  it("preserves a rejected draft, requires an explicit retry, and does not locally block community messages", async () => {
    const user = userEvent.setup();
    const sendMessage = vi.fn().mockResolvedValue({
      message: {
        type: "error",
        text: "This message appears unrelated to the Study Circle's academic focus. Please keep discussion focused on learning."
      }
    });
    render(<StreamMessageComposer channel={createChannel(sendMessage)} communityId="community-1" />);
    const textarea = screen.getByPlaceholderText(/type a message/i);
    await user.type(textarea, "Please help me with this topic");
    await user.click(screen.getByTitle("Send message"));

    expect(await screen.findByRole("alert")).toHaveTextContent(/academic focus/i);
    expect(screen.getByRole("alert")).not.toHaveTextContent("promotional content");
    expect(textarea).toHaveValue("Please help me with this topic");
    expect(localStorage.getItem("studyconnect_draft_messaging:group-channel")).toBe("Please help me with this topic");
    expect(sendMessage).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTitle("Send message"));
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
  });

  it("shows a normal send error without claiming the message was off topic", async () => {
    const user = userEvent.setup();
    const sendMessage = vi.fn().mockRejectedValue(new Error("network down"));
    render(<StreamMessageComposer channel={createChannel(sendMessage)} communityId="community-1" />);
    const textarea = screen.getByPlaceholderText(/type a message/i);
    await user.type(textarea, "An academic question");
    await user.click(screen.getByTitle("Send message"));

    expect(await screen.findByRole("alert")).toHaveTextContent(/could not be sent/i);
    expect(screen.queryByText(/unrelated to this study circle/i)).not.toBeInTheDocument();
    expect(textarea).toHaveValue("An academic question");
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("preserves a generic Stream moderation rejection without calling it an academic rejection", async () => {
    const user = userEvent.setup();
    const sendMessage = vi.fn().mockResolvedValue({
      message: { type: "error", text: "Message was blocked by moderation policies" }
    });
    render(<StreamMessageComposer channel={createChannel(sendMessage)} communityId="community-1" />);
    const textarea = screen.getByPlaceholderText(/type a message/i);
    await user.type(textarea, "Keep this message");
    await user.click(screen.getByTitle("Send message"));

    expect(await screen.findByRole("alert")).toHaveTextContent(/stream moderation did not accept/i);
    expect(screen.queryByText(/unrelated to this study circle/i)).not.toBeInTheDocument();
    expect(textarea).toHaveValue("Keep this message");
  });

  it.each([
    ["expired authentication", { response: { status: 401 } }, /session has expired/i],
    ["permission denial", { response: { status: 403 } }, /do not have permission/i]
  ])("describes %s separately from a moderation rejection", async (_name, failure, expected) => {
    const user = userEvent.setup();
    const sendMessage = vi.fn().mockRejectedValue(failure);
    render(<StreamMessageComposer channel={createChannel(sendMessage)} communityId="community-1" />);
    await user.type(screen.getByPlaceholderText(/type a message/i), "Keep my draft");
    await user.click(screen.getByTitle("Send message"));

    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
    expect(screen.queryByText(/unrelated to this study circle/i)).not.toBeInTheDocument();
  });

  it("keeps an uploaded attachment available after a rejected send", async () => {
    const user = userEvent.setup();
    const sendMessage = vi.fn().mockResolvedValue({ message: { type: "error" } });
    const channel = {
      ...createChannel(sendMessage),
      sendFile: vi.fn().mockResolvedValue({ file: "https://cdn.example/notes.pdf" })
    } as unknown as StreamChannel;
    const { container } = render(<StreamMessageComposer channel={channel} communityId="community-1" />);
    const fileInput = container.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];
    if (!fileInput) throw new Error("File input not found");
    await user.upload(fileInput, new File(["notes"], "notes.pdf", { type: "application/pdf" }));
    expect(await screen.findByTestId("pending-attachments")).toHaveTextContent("notes.pdf");
    await user.type(screen.getByPlaceholderText(/type a message/i), "Read my notes");
    await user.click(screen.getByTitle("Send message"));

    expect(await screen.findByText("Message not sent")).toBeInTheDocument();
    expect(screen.getByTestId("pending-attachments")).toHaveTextContent("notes.pdf");
  });

  it("recognizes the documented response envelope on send without treating other errors as moderation", async () => {
    const sendMessage = vi.fn().mockResolvedValue({ message: { type: "error" } });
    const { container } = render(<StreamMessageComposer channel={createChannel(sendMessage)} communityId="community-1" />);
    const textarea = screen.getByPlaceholderText(/type a message/i);
    fireEvent.change(textarea, { target: { value: "Keep this draft" } });
    fireEvent.click(screen.getByTitle("Send message"));
    expect(await screen.findByText("Message not sent")).toBeInTheDocument();
    expect(container.querySelector('[role="alert"]')).toBeInTheDocument();
  });
});
