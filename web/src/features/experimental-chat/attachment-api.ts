import { apiClient } from "../../api/client";
import type { ApiResponse } from "../../types/auth";

export const MAX_CHAT_FILES = 4;
export const MAX_CHAT_FILE_BYTES = 8 * 1024 * 1024;

export interface ChatAttachment {
  id: string;
  category: "image" | "document" | "voice";
  fileName: string;
  mime: string;
  size: number;
  durationMs?: number;
}

const prefix = (conversationId: string) => `/api/experimental-chat/v1/conversations/${conversationId}/attachments`;

export const attachmentApi = {
  async upload(conversationId: string, uploadId: string, file: File, signal: AbortSignal, progress: (percent: number) => void) {
    const data = new FormData();
    const typeByExtension: Record<string, string> = {
      jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
      pdf: "application/pdf", txt: "text/plain", wav: "audio/wav"
    };
    const fallback = typeByExtension[file.name.split(".").at(-1)?.toLowerCase() ?? ""];
    data.append("file", !file.type && fallback ? file.slice(0, file.size, fallback) : file, file.name);
    const response = await apiClient.put<ApiResponse<ChatAttachment>>(`${prefix(conversationId)}/${uploadId}`, data, {
      headers: { "Content-Type": "multipart/form-data" },
      signal,
      onUploadProgress: ({ loaded, total }) => { if (total) progress(Math.min(100, Math.round(100 * loaded / total))); }
    });
    return response.data.data;
  },
  async cancel(conversationId: string, uploadId: string) {
    await apiClient.delete(`${prefix(conversationId)}/${uploadId}`);
  },
  async fetch(conversationId: string, id: string, signal: AbortSignal) {
    const response = await apiClient.get<Blob>(`${prefix(conversationId)}/${id}/download`, { responseType: "blob", signal });
    return response.data;
  }
};
