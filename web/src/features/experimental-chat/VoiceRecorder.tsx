import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { useChatObjectUrl } from "./attachment-object-url";
import { recordingMime, toVoiceFile, VOICE_LIMIT_SECONDS } from "./voice-file";

interface Recording {
  stream: MediaStream;
  recorder: MediaRecorder;
  timer?: number;
  detach?: () => void;
}

function release(recording: Recording, cancel: boolean) {
  window.clearTimeout(recording.timer);
  recording.detach?.();
  if (cancel) {
    recording.recorder.ondataavailable = null;
    recording.recorder.onstop = null;
    recording.recorder.onerror = null;
  }
  try {
    if (recording.recorder.state !== "inactive") recording.recorder.stop();
    return true;
  } catch { return false; }
  finally { for (const track of recording.stream.getTracks()) track.stop(); }
}

export function VoiceRecorder({ disabled, add }: { disabled: boolean; add: (files: File[]) => void }) {
  const [phase, setPhase] = useState<"idle" | "requesting" | "recording" | "preparing">("idle");
  const [file, setFile] = useState<File>();
  const [error, setError] = useState("");
  const version = useRef(0);
  const recording = useRef<Recording | undefined>(undefined);
  const preview = useChatObjectUrl(file);

  useEffect(() => () => {
    version.current++;
    if (recording.current) release(recording.current, true);
  }, []);

  function stop() {
    if (!recording.current) return;
    setPhase("preparing");
    if (!release(recording.current, false)) {
      cancel();
      setError("Recording was interrupted. Try again.");
    }
  }

  function cancel() {
    version.current++;
    if (recording.current) release(recording.current, true);
    recording.current = undefined;
    setFile(undefined);
    setPhase("idle");
    setError("");
  }

  async function start() {
    const mimeType = recordingMime();
    setError("");
    if (!mimeType) { setError("Voice recording is unavailable in this browser or page."); return; }
    const current = ++version.current;
    setPhase("requesting");
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (current !== version.current) { stream.getTracks().forEach((track) => track.stop()); return; }
      if (document.visibilityState === "hidden") {
        stream.getTracks().forEach((track) => track.stop());
        setPhase("idle");
        setError("Return to this tab to record a voice note.");
        return;
      }
      const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64_000 });
      const capture: Recording = { stream, recorder };
      recording.current = capture;
      const chunks: Blob[] = [];
      let bytes = 0;
      recorder.ondataavailable = ({ data }) => {
        bytes += data.size;
        if (bytes > 4 * 1024 * 1024) {
          cancel();
          setError("The recording exceeded the capture limit. Record a shorter note.");
        } else if (data.size) chunks.push(data);
      };
      recorder.onstop = () => {
        window.clearTimeout(capture.timer);
        capture.detach?.();
        capture.stream.getTracks().forEach((track) => track.stop());
        recording.current = undefined;
        if (current !== version.current) return;
        setPhase("preparing");
        void toVoiceFile(new Blob(chunks, { type: recorder.mimeType || mimeType })).then((saved) => {
          if (current === version.current) setFile(saved);
        }).catch(() => {
          if (current === version.current) setError("This recording could not be prepared. Try recording again.");
        }).finally(() => {
          if (current === version.current) setPhase("idle");
        });
      };
      recorder.onerror = () => { cancel(); setError("Recording was interrupted. Try again."); };
      recorder.start(250);
      const onBackground = () => { if (document.visibilityState === "hidden") stop(); };
      document.addEventListener("visibilitychange", onBackground);
      window.addEventListener("pagehide", stop);
      capture.detach = () => {
        document.removeEventListener("visibilitychange", onBackground);
        window.removeEventListener("pagehide", stop);
      };
      capture.timer = window.setTimeout(stop, VOICE_LIMIT_SECONDS * 1000);
      setPhase("recording");
    } catch (failure) {
      if (recording.current) release(recording.current, true);
      else stream?.getTracks().forEach((track) => track.stop());
      if (current !== version.current) return;
      recording.current = undefined;
      setPhase("idle");
      setError(failure instanceof DOMException && failure.name === "NotAllowedError"
        ? "Microphone permission was denied." : "The microphone could not start. Check your recording device.");
    }
  }

  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      {phase === "idle" && !file && <Button type="button" variant="outline" size="sm" className="min-h-10 sm:min-h-0"
        onClick={() => void start()} disabled={disabled}>Record voice note</Button>}
      {phase === "recording" && <Button type="button" variant="outline" size="sm" onClick={stop}>Stop recording</Button>}
      {phase !== "idle" && <Button type="button" variant="outline" size="sm" onClick={cancel}>Cancel recording</Button>}
      {phase === "requesting" && <span role="status" className="text-sm">Waiting for microphone permission…</span>}
      {phase === "recording" && <span role="status" className="text-sm">Recording · up to 60 seconds</span>}
      {phase === "preparing" && <span role="status" className="text-sm">Preparing voice note…</span>}
    </div>
    {file && <div className="flex flex-wrap items-center gap-2">
      {preview && <audio src={preview} controls preload="metadata" aria-label="Voice note preview" className="max-w-full" />}
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => { add([file]); setFile(undefined); }}>Attach voice note</Button>
      <Button type="button" variant="outline" size="sm" onClick={cancel}>Delete recording</Button>
    </div>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>;
}
