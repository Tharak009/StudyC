const ACADEMIC_REJECTION_TEXT =
  "This message appears unrelated to the Study Circle's academic focus. Please keep discussion focused on learning.";

function getStreamErrorMessage(value: unknown): { type?: unknown; text?: unknown } | undefined {
  if (!value || typeof value !== "object") return undefined;

  const candidate = value as {
    message?: { type?: unknown; text?: unknown };
    data?: { message?: { type?: unknown; text?: unknown } };
    response?: { data?: { message?: { type?: unknown; text?: unknown } } };
  };
  const message =
    candidate.message ??
    candidate.data?.message ??
    candidate.response?.data?.message;

  return message;
}

/** Stream represents a pre-send rejection as a resolved HTTP 200 message envelope with type "error". */
export function isStreamModerationRejection(value: unknown): boolean {
  return getStreamErrorMessage(value)?.type === "error";
}

/** Matches the specific rejection envelope returned by StudyConnect's academic pre-send hook. */
export function isAcademicModerationRejection(value: unknown): boolean {
  const message = getStreamErrorMessage(value);
  return message?.type === "error" && message.text === ACADEMIC_REJECTION_TEXT;
}

export const ACADEMIC_MODERATION_REJECTION_NOTICE =
  "This message appears unrelated to the Study Circle’s academic focus. Edit it to keep the discussion on topic, then try again.";

export const STREAM_MODERATION_REJECTION_NOTICE =
  "Stream moderation did not accept this message. Edit it or try again.";
