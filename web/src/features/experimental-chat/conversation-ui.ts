import { useEffect, useRef } from "react";
import { directErrorCode } from "./direct-api";

export function dateLabel(date: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(new Date(date));
}

const clockFormat = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const calendarFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function messageTime(date: string) {
  return clockFormat.format(new Date(date));
}

export function sameMessageDay(first: string, second: string) {
  return new Date(first).toDateString() === new Date(second).toDateString();
}

export function messageDay(date: string, now = new Date()) {
  const day = new Date(date).toDateString();
  if (day === now.toDateString()) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return day === yesterday.toDateString() ? "Yesterday" : calendarFormat.format(new Date(date));
}

export function sendError(error: unknown) {
  switch (directErrorCode(error)) {
    case "CHAT_REVISION_CONFLICT": return "This message changed. Your edit is still here. Review the latest message and try again.";
    case "CHAT_MESSAGE_UNAVAILABLE": return "This message is no longer available.";
    case "ATTACHMENT_UNAVAILABLE": return "A staged file is no longer available. Upload it again before sending.";
    case "CHAT_MESSAGE_PERMISSION_DENIED": return "You do not have permission to change this message.";
    case "ACADEMIC_POLICY_BLOCKED": return "This message appears off-topic for the group’s academic policy. Edit it and try again.";
    case "ACADEMIC_POLICY_UNAVAILABLE": return "This group cannot accept messages until its academic policy is configured.";
    case "GROUP_READ_ONLY": return "Your group membership is read-only.";
    case "DIRECT_TRANSACTIONS_REQUIRED": return "Sending requires a MongoDB deployment that supports transactions.";
    case "IDEMPOTENCY_CONFLICT": return "This retry key was already used for different content. Edit the draft to send a new message.";
    case "RATE_LIMITED": return "Too many requests. Wait a moment, then retry.";
    default: return "The message could not be confirmed as saved. Retry to check or save it.";
  }
}

export function useRequestLifetime() {
  const current = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    current.current = controller;
    return () => controller.abort();
  }, []);
  return current;
}
