import { isAxiosError } from "axios";
import { apiClient } from "../../api/client";
import type { ApiResponse } from "../../types/auth";
import type { ChatAttachment } from "./attachment-api";

export const DIRECT_TEXT_LIMIT = 2_000;
export const directKeys = (accountId: string) => ["experimental-chat", "direct", accountId] as const;

export interface DirectConversation {
  id: string;
  peer: { id: string; name: string; avatar?: string };
  lastActivityAt: string;
  lastSequence: number;
  preview: string;
}

export type DiscoverableStudent = DirectConversation["peer"] & { department?: string; academicYear?: number };

export interface DirectMessage {
  id: string;
  conversationId: string;
  senderId: string;
  sender?: { id: string; name: string; avatar?: string };
  clientMessageId?: string;
  text: string;
  sequence: number;
  revision: number;
  createdAt: string;
  editedAt?: string;
  deletedAt?: string;
  replyToMessageId?: string;
  threadRootId?: string;
  threadReplyCount?: number;
  replyPreview?: { id: string; text: string; deleted: boolean; revision: number };
  reactions?: { emoji: string; count: number; mine: boolean }[];
  attachments?: ChatAttachment[];
}

export interface DirectDraft { clientMessageId: string; text: string; replyToMessageId?: string; threadRootId?: string; attachmentIds?: string[] }
export interface ReadState { own: number; peer?: number }
interface Page<T> { items: T[]; nextCursor: string | null }
type Inbox = Page<DirectConversation> & { writesAvailable: boolean };
type History = Page<DirectMessage> & { syncCursor: string; mutationCursor?: string; readState?: ReadState };
type Changes = { items: DirectMessage[]; syncCursor: string; hasMore: boolean; readState?: ReadState };
type Thread = Page<DirectMessage> & { root: DirectMessage; lastSequence: number };

const base = "/api/experimental-chat/v1/conversations";
const messagePath = (id: string, message: string) => `${base}/${id}/messages/${message}`;
async function get<T>(path: string, signal: AbortSignal, cursor?: string, timeout?: number) {
  const response = await apiClient.get<ApiResponse<T>>(path, { signal, timeout, params: cursor ? { cursor } : undefined });
  return response.data.data;
}

export const directApi = {
  async discoverStudents(name: string, signal: AbortSignal) {
    const response = await apiClient.get<ApiResponse<{ items: DiscoverableStudent[] }>>(
      "/api/experimental-chat/v1/students", { signal, params: { q: name } }
    );
    return response.data.data.items;
  },
  list: (signal: AbortSignal, cursor?: string) => get<Inbox>(base, signal, cursor),
  async start(peerUserId: string, signal: AbortSignal) {
    const response = await apiClient.post<ApiResponse<DirectConversation>>(`${base}/direct`, { peerUserId }, { signal });
    return response.data.data;
  },
  history: (id: string, signal: AbortSignal, cursor?: string) =>
    get<History>(`${base}/${id}/messages`, signal, cursor),
  changes: (id: string, signal: AbortSignal, cursor: string) =>
    get<Changes>(`${base}/${id}/changes`, signal, cursor, 8_000),
  thread: (id: string, root: string, signal: AbortSignal, cursor?: string) =>
    get<Thread>(`${messagePath(id, root)}/thread`, signal, cursor),
  message: (id: string, messageId: string, signal: AbortSignal) => get<DirectMessage>(messagePath(id, messageId), signal),
  async edit(id: string, messageId: string, text: string, expectedRevision: number, signal: AbortSignal) {
    return (await apiClient.patch<ApiResponse<DirectMessage>>(messagePath(id, messageId), { text, expectedRevision }, { signal })).data.data;
  },
  async remove(id: string, messageId: string, signal: AbortSignal) {
    return (await apiClient.delete<ApiResponse<DirectMessage>>(messagePath(id, messageId), { signal })).data.data;
  },
  async react(id: string, messageId: string, emoji: string, active: boolean, signal: AbortSignal) {
    await apiClient.put(`${messagePath(id, messageId)}/reaction`, { emoji, active }, { signal });
  },
  async markRead(id: string, messageId: string, signal: AbortSignal) {
    return (await apiClient.put<ApiResponse<{ lastReadSequence: number }>>(`${base}/${id}/read`, { messageId }, { signal })).data.data;
  },
  async send(id: string, draft: DirectDraft, signal: AbortSignal) {
    const response = await apiClient.post<ApiResponse<DirectMessage>>(`${base}/${id}/messages`, draft, { signal, timeout: 12_000 });
    return response.data.data;
  }
};

export function isDirectDenied(error: unknown) {
  return isAxiosError(error) && [401, 403, 404].includes(error.response?.status ?? 0);
}

export function directErrorCode(error: unknown) {
  if (isAxiosError<{ code?: string }>(error)) return error.response?.data?.code;
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
  return undefined;
}
