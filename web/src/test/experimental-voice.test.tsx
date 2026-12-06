import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceRecorder } from "../features/experimental-chat/VoiceRecorder";
import * as voiceFile from "../features/experimental-chat/voice-file";

const mediaDescriptor = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");

function setup(supported = true) {
  const stop = vi.fn();
  const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  vi.stubGlobal("AudioContext", class {});
  vi.stubGlobal("MediaRecorder", class {
    static isTypeSupported() { return supported; }
    state = "inactive";
    mimeType = "audio/webm;codecs=opus";
    ondataavailable?: (event: { data: Blob }) => void;
    onstop?: () => void;
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob(["sample"]) });
        this.onstop?.();
      });
    }
  });
  return { getUserMedia, stop };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (mediaDescriptor) Object.defineProperty(navigator, "mediaDevices", mediaDescriptor);
  else Reflect.deleteProperty(navigator, "mediaDevices");
});

describe("experimental voice notes", () => {
  it("asks for audio only after a click, stops tracks, previews, and attaches the requested recording", async () => {
    const { getUserMedia, stop } = setup();
    const { URL: NativeUrl } = globalThis;
    const revoke = vi.fn();
    vi.stubGlobal("URL", class extends NativeUrl {
      static createObjectURL() { return "blob:voice"; }
      static revokeObjectURL = revoke;
    });
    const file = new File(["voice"], "Voice note.wav", { type: "audio/wav" });
    vi.spyOn(voiceFile, "toVoiceFile").mockResolvedValue(file);
    const add = vi.fn();
    render(<VoiceRecorder disabled={false} add={add} />);
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Record voice note" }));
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    expect(await screen.findByLabelText("Voice note preview")).toBeInTheDocument();
    expect(stop).toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Attach voice note" }));
    expect(add).toHaveBeenCalledWith([file]);
    expect(revoke).toHaveBeenCalledWith("blob:voice");
  });

  it("handles unsupported formats and microphone permission denial", async () => {
    const unsupported = setup(false);
    const view = render(<VoiceRecorder disabled={false} add={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Record voice note" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Voice recording is unavailable");
    expect(unsupported.getUserMedia).not.toHaveBeenCalled();
    view.unmount();
    const supported = setup();
    supported.getUserMedia.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    render(<VoiceRecorder disabled={false} add={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Record voice note" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Microphone permission was denied.");
  });

  it("stops tracks if permission resolves after leaving the conversation", async () => {
    const { getUserMedia, stop } = setup();
    let grant!: (stream: unknown) => void;
    getUserMedia.mockReturnValue(new Promise((resolve) => { grant = resolve; }));
    const view = render(<VoiceRecorder disabled={false} add={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Record voice note" }));
    view.unmount();
    await act(async () => grant({ getTracks: () => [{ stop }] }));
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
  });

  it("stops microphone capture in a background tab and keeps the result unsent", async () => {
    const { stop } = setup();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const file = new File(["voice"], "Voice note.wav", { type: "audio/wav" });
    vi.spyOn(voiceFile, "toVoiceFile").mockResolvedValue(file);
    const add = vi.fn();
    render(<VoiceRecorder disabled={false} add={add} />);
    fireEvent.click(screen.getByRole("button", { name: "Record voice note" }));
    await screen.findByRole("button", { name: "Stop recording" });
    visibility.mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    expect(stop).toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: "Attach voice note" })).toBeInTheDocument();
    expect(add).not.toHaveBeenCalled();
  });
});
