import { useCallback, useEffect, useRef, useState } from "react";
import { attachmentApi, MAX_CHAT_FILE_BYTES, MAX_CHAT_FILES, type ChatAttachment } from "./attachment-api";
import { directErrorCode } from "./direct-api";

export interface AttachmentDraft {
  id: string;
  uploadId: string;
  file: File;
  status: "selected" | "uploading" | "ready" | "failed";
  progress: number;
  attachment?: ChatAttachment;
  error?: string;
}

function uploadError(error: unknown) {
  switch (directErrorCode(error)) {
    case "ATTACHMENT_FORMAT": return "This file type or content is unsupported.";
    case "ATTACHMENT_FILENAME": return "Rename the file using letters, numbers and ordinary punctuation.";
    case "ATTACHMENT_TOO_LARGE": return "The file exceeds 8 MiB.";
    case "ATTACHMENT_QUOTA": return "You have too many staged files. Remove some and retry.";
    case "GROUP_READ_ONLY": return "Your group membership is read-only.";
    case "ATTACHMENT_UPLOAD_PENDING": return "The server is still checking this file. Retry shortly.";
    case "ATTACHMENT_SCAN_UNAVAILABLE": return "File scanning is unavailable. Try uploading again later.";
    case "ATTACHMENT_SCAN_REJECTED": return "This file did not pass the security scan. Remove it before sending.";
    default: return "The upload did not finish. Try again.";
  }
}

export function useAttachmentDrafts(conversationId: string, scope: string, enabled: boolean) {
  const [drafts, setDrafts] = useState<Record<string, AttachmentDraft[]>>({});
  const [notice, setNotice] = useState("");
  const controllers = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const active = controllers.current;
    if (!enabled) { setDrafts({}); setNotice(""); }
    return () => {
      for (const controller of active.values()) controller.abort();
      active.clear();
    };
  }, [conversationId, enabled]);
  const items = drafts[scope] ?? [];

  function update(key: string, id: string, patch: Partial<AttachmentDraft>) {
    setDrafts((old) => ({ ...old, [key]: (old[key] ?? []).map((row) => row.id === id ? { ...row, ...patch } : row) }));
  }

  async function start(key: string, row: AttachmentDraft) {
    if (!enabled || controllers.current.has(row.id)) return;
    const controller = new AbortController();
    controllers.current.set(row.id, controller);
    update(key, row.id, { status: "uploading", progress: 0, error: undefined });
    try {
      const attachment = await attachmentApi.upload(conversationId, row.uploadId, row.file, controller.signal,
        (progress) => { if (!controller.signal.aborted) update(key, row.id, { progress }); });
      if (!controller.signal.aborted) update(key, row.id, { status: "ready", attachment, progress: 100 });
    } catch (error) {
      if (!controller.signal.aborted) update(key, row.id, { status: "failed", error: uploadError(error),
        ...(directErrorCode(error) === "ATTACHMENT_UPLOAD_RESTART" && { uploadId: crypto.randomUUID() }) });
    } finally {
      if (controllers.current.get(row.id) === controller) controllers.current.delete(row.id);
    }
  }

  function add(files: File[]) {
    setNotice("");
    const valid = files.filter((file) => file.size > 0 && file.size <= MAX_CHAT_FILE_BYTES);
    const room = Math.min(MAX_CHAT_FILES - items.length, 8 - Object.values(drafts).flat().length);
    if (valid.length !== files.length) setNotice("Choose non-empty files up to 8 MiB each.");
    else if (files.length > room) setNotice("Choose up to four files per message and eight across drafts.");
    const batch = valid.slice(0, room).map((file): AttachmentDraft => ({
      id: crypto.randomUUID(), uploadId: crypto.randomUUID(), file, status: "selected", progress: 0
    }));
    setDrafts((old) => ({ ...old, [scope]: [...(old[scope] ?? []), ...batch] }));
    for (const row of batch) void start(scope, row);
  }

  function cancel(row: AttachmentDraft, remove: boolean) {
    controllers.current.get(row.id)?.abort();
    controllers.current.delete(row.id);
    if (row.status !== "selected") void attachmentApi.cancel(conversationId, row.uploadId).catch(() => {});
    if (remove) setDrafts((old) => ({ ...old, [scope]: (old[scope] ?? []).filter((item) => item.id !== row.id) }));
    else update(scope, row.id, { uploadId: crypto.randomUUID(), status: "selected", progress: 0, error: undefined, attachment: undefined });
  }

  const forget = useCallback((key: string, ids?: string[]) => {
    if (!ids?.length) return;
    setDrafts((old) => ({ ...old, [key]: (old[key] ?? []).filter((row) => !row.attachment || !ids.includes(row.attachment.id)) }));
  }, []);

  function restage(key: string, ids: string[]) {
    setDrafts((old) => ({ ...old, [key]: (old[key] ?? []).map((row) => row.attachment && ids.includes(row.attachment.id)
      ? { ...row, status: "failed", uploadId: crypto.randomUUID(), attachment: undefined, error: "This staged file is unavailable. Upload it again." }
      : row) }));
  }

  return { items, notice, add, cancel, start: (row: AttachmentDraft) => start(scope, row), forget, restage };
}
