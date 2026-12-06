import { z } from "zod";
import { ApiError } from "../../utils/api-error.js";
import { experimentalId, experimentalPage } from "./contracts.js";
import { ATTACHMENT_LIMIT } from "./attachment-files.js";

export const DIRECT_TEXT_LIMIT = 2_000;
export const directPeer = z.object({ peerUserId: experimentalId }).strict();
export const directTarget = z.object({ conversationId: experimentalId }).strict();
export const messageTarget = directTarget.extend({ messageId: experimentalId });
const messageText = z.string().max(DIRECT_TEXT_LIMIT).trim();
const messageFields = z.object({
  clientMessageId: z.string().uuid().transform((id) => id.toLowerCase()),
  text: messageText.default(""),
  attachmentIds: z.array(experimentalId).max(ATTACHMENT_LIMIT)
    .refine((ids) => new Set(ids).size === ids.length, "Attachments must be unique.").optional(),
  replyToMessageId: experimentalId.optional(),
  threadRootId: experimentalId.optional()
}).strict();
const hasContent = (item: { text: string; attachmentIds?: string[] }) => Boolean(item.text || item.attachmentIds?.length);
const contentRequired = "Enter text or attach a file.";
export const directMessageInput = messageFields.refine(hasContent, contentRequired);
export const editMessageInput = z.object({ text: messageText, expectedRevision: z.number().int().positive().safe() }).strict();
export const directSendEvent = directTarget.merge(messageFields).strict().refine(hasContent, contentRequired);
export const directPage = experimentalPage.pick({ limit: true }).extend({
  cursor: z.string().max(80).optional()
}).strict();
export type DirectMessageInput = z.infer<typeof directMessageInput>;
export type DirectPage = z.infer<typeof directPage>;

export function invalidDirectInput() {
  return new ApiError(422, "Invalid direct messaging request", [], "INVALID_DIRECT_INPUT");
}

export function messageCursor(conversationId: string, sequence: number, mode: "before" | "after") {
  return `${mode}.${conversationId}.${sequence}`;
}

export function parseMessageCursor(cursor: string, conversationId: string, mode: "before" | "after") {
  const match = /^(before|after)\.([a-f0-9]{24})\.(\d{1,16})$/.exec(cursor);
  const sequence = Number(match?.[3]);
  if (!match || match[1] !== mode || match[2] !== conversationId || !Number.isSafeInteger(sequence)) {
    throw invalidDirectInput();
  }
  return sequence;
}
