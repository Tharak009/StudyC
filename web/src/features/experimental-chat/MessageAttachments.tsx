import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { attachmentApi, type ChatAttachment } from "./attachment-api";
import { useChatObjectUrl } from "./attachment-object-url";

function fileSize(size: number) {
  return size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(1)} MiB` : `${Math.max(1, Math.round(size / 1024))} KiB`;
}

function showDownload(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const revoke = URL.revokeObjectURL.bind(URL);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  try { link.click(); }
  finally {
    link.remove();
    window.setTimeout(() => revoke(url), 1_000);
  }
}

function AttachmentItem({ conversationId, file }: { conversationId: string; file: ChatAttachment }) {
  const frame = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  const request = useRef<AbortController | undefined>(undefined);
  const thumbnailRequest = useRef<AbortController | undefined>(undefined);
  const [thumbnail, setThumbnail] = useState<Blob>();
  const [thumbError, setThumbError] = useState(false);
  const [media, setMedia] = useState<Blob>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const thumbUrl = useChatObjectUrl(thumbnail);
  const mediaUrl = useChatObjectUrl(media);
  const image = file.category === "image";
  const voice = file.category === "voice";

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    const target = dialog.current;
    if (!target || !mediaUrl) return;
    if (typeof target.showModal === "function") target.showModal();
    else target.setAttribute("open", "");
    return () => {
      if (typeof target.close === "function") target.close();
      else target.removeAttribute("open");
    };
  }, [mediaUrl]);
  useEffect(() => {
    const target = frame.current;
    if (!image || !target || typeof IntersectionObserver === "undefined") return;
    const controller = new AbortController();
    thumbnailRequest.current = controller;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void attachmentApi.fetch(conversationId, file.id, controller.signal)
        .then((blob) => { if (!controller.signal.aborted) setThumbnail(blob); })
        .catch(() => { if (!controller.signal.aborted) setThumbError(true); });
    });
    observer.observe(target);
    return () => {
      controller.abort();
      thumbnailRequest.current = undefined;
      observer.disconnect();
    };
  }, [conversationId, file.id, image]);

  async function load(download: boolean) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setBusy(true);
    try {
      const blob = await attachmentApi.fetch(conversationId, file.id, controller.signal);
      if (controller.signal.aborted) return;
      if (download) showDownload(blob, file.fileName);
      else setMedia(blob);
    } catch {
      if (!controller.signal.aborted) {
        thumbnailRequest.current?.abort();
        setThumbnail(undefined);
        setMedia(undefined);
        setError("This attachment could not be opened. It may no longer be available.");
      }
    } finally {
      request.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <div ref={frame} className="min-w-0 space-y-2 rounded-lg border border-border bg-background p-2 text-foreground">
    {image && thumbUrl && !thumbError &&
      <img src={thumbUrl} alt={file.fileName} onError={() => setThumbError(true)} className="max-h-48 max-w-full rounded object-contain" />}
    {image && thumbError && <p className="text-xs text-muted-foreground">Image preview unavailable.</p>}
    <p className="break-words text-sm font-medium [overflow-wrap:anywhere]">{file.fileName}</p>
    <p className="text-xs text-muted-foreground">{fileSize(file.size)} · {voice && file.durationMs
      ? `${Math.ceil(file.durationMs / 1000)} s voice note` : file.mime}</p>
    {voice && mediaUrl && <audio src={mediaUrl} aria-label={file.fileName} controls preload="metadata" className="max-w-full"
      onError={() => setError("Playback is unavailable in this browser.")} />}
    <div className="flex flex-wrap gap-2">
      {(image || (voice && !mediaUrl)) && <Button type="button" size="sm" variant="outline" disabled={busy}
        aria-label={image ? `Open image ${file.fileName}` : `Load voice note ${file.fileName}`} onClick={() => void load(false)}>
        {image ? "Open image" : "Load voice note"}
      </Button>}
      {voice && mediaUrl && <Button type="button" size="sm" variant="outline" onClick={() => setMedia(undefined)}>Close playback</Button>}
      <Button type="button" size="sm" variant="outline" disabled={busy} aria-label={`Download ${file.fileName}`}
        onClick={() => void load(true)}>Download</Button>
    </div>
    {busy && <p role="status" className="text-xs">Accessing file…</p>}
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    {image && <dialog ref={dialog} aria-labelledby={label} onCancel={() => setMedia(undefined)} onClose={() => setMedia(undefined)}
      className="m-auto max-h-[90dvh] w-[min(94vw,48rem)] rounded-xl border border-border bg-background p-4 text-foreground backdrop:bg-black/60">
      <header className="mb-3 flex items-center justify-between gap-2">
        <h3 id={label} className="break-words font-semibold [overflow-wrap:anywhere]">{file.fileName}</h3>
        <Button type="button" size="sm" variant="outline" onClick={() => setMedia(undefined)}>Close image</Button>
      </header>
        {mediaUrl && <img src={mediaUrl} alt={file.fileName} className="max-h-[70dvh] max-w-full justify-self-center object-contain"
          onError={() => { setMedia(undefined); setError("The image could not be displayed."); }} />}
    </dialog>}
  </div>;
}

export function MessageAttachments({ conversationId, attachments }: { conversationId: string; attachments?: ChatAttachment[] }) {
  if (!attachments?.length) return null;
  return <div className="space-y-2">{attachments.map((file) => <AttachmentItem key={file.id} conversationId={conversationId} file={file} />)}</div>;
}
