/**
 * Pure, deterministic academic-scope classifier. Callers must resolve the
 * community configuration and any trusted context before calling this module.
 * This module deliberately performs no persistence, logging, or network I/O.
 */

export type AcademicDecision = "ALLOW" | "WARN_ALLOW" | "BLOCK";
export type AcademicSenderKind = "user" | "system" | "bot";
export type AcademicReasonCode =
  | "MODERATION_DISABLED"
  | "NON_USER_MESSAGE"
  | "INVALID_CONFIGURATION"
  | "INCOMPLETE_CONFIGURATION"
  | "INVALID_TEXT"
  | "EMPTY_MESSAGE"
  | "MESSAGE_TOO_LARGE"
  | "GREETING_OR_ACKNOWLEDGEMENT"
  | "ACADEMIC_EVIDENCE"
  | "AMBIGUOUS_CONTENT"
  | "CLEARLY_UNRELATED"
  | "PROMOTIONAL_SPAM";

export interface AcademicModerationConfiguration {
  /** Only the literal boolean true activates classification. */
  enabled?: boolean;
  subject?: string;
  permittedTopics?: readonly string[];
}

/** Context and configuration are trusted backend-resolved values, never client claims. */
export interface AcademicClassifierInput {
  text?: unknown;
  configuration?: AcademicModerationConfiguration | null;
  senderKind?: AcademicSenderKind;
  trustedCommunityContext?: {
    name?: unknown;
    description?: unknown;
    category?: unknown;
    tags?: unknown;
  };
  /** At most the three immediately relevant, backend-selected messages. */
  trustedRecentMessages?: readonly unknown[];
}

export interface AcademicClassificationResult {
  decision: AcademicDecision;
  /** Safe to show to a student; contains no matched terms or internal scores. */
  reason: string;
  reasonCode: AcademicReasonCode;
  inputStatus: "VALID" | "INVALID";
  classifierVersion: "academic-scope-v1";
}

export const ACADEMIC_CLASSIFIER_MAX_TEXT_LENGTH = 5_000;
const MAX_SCOPE_ITEMS = 24;
const MAX_SCOPE_ITEM_LENGTH = 120;
const MAX_CONTEXT_MESSAGES = 3;
const MAX_CONTEXT_MESSAGE_LENGTH = 1_000;

const GENERIC_SCOPE_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "by", "for", "from", "in", "into",
  "is", "it", "of", "on", "or", "the", "to", "with", "about", "basics",
  "class", "course", "data", "discussion", "introduction", "learning", "model",
  "problem", "programming", "school", "study", "subject", "topic", "topics"
]);

const EDUCATIONAL_INTENT = [
  /\bhow (?:do|does|can|would|should)\b/u,
  /\bwhy (?:does|do|is|are|would|isn't|doesn't)\b/u,
  /\bwhat (?:is|are|does|would)\b/u,
  /\b(?:explain|understand|derive|prove|debug|debugging|implement|solve|calculate)\b/u,
  /\b(?:help me|help with|stuck on|getting an error|error when|exception when)\b/u,
  /\b(?:difference between|approach to|example of|how it works|solution for)\b/u,
  /\b(?:tutorial|documentation|lecture notes|study resource|reference)\b/u
];

const FOLLOW_UP = [
  /^(?:why|how|what about (?:the )?(?:second|first|other|that)|can you explain(?: that| the .+)?|could you explain(?: that| the .+)?)[?!., ]*$/u,
  /^(?:that worked|i still get an error|can you show (?:another|one more) example|what do you mean)[?!., ]*$/u
];

const GREETINGS_AND_ACKNOWLEDGEMENTS = new Set([
  "hi", "hello", "hey", "good morning", "good afternoon", "good evening",
  "thanks", "thank you", "thank you so much", "thx", "ty", "ok", "okay",
  "got it", "done", "welcome", "bye", "goodbye"
]);

const PROMOTION_MARKER = /\b(?:advertisement|ad|promo(?:tion)?|discount|sale|giveaway|guaranteed profit|earn money|crypto investment|casino|limited time offer|special offer|buy now|free money)\b/iu;
const PROMOTION_ACTION = /\b(?:buy|purchase|subscribe|follow|join|click|claim|order|sign up|register|dm me|message me|use code)\b/iu;
const URL_PATTERN = /(?:https?:\/\/|www\.)[^\s<>]+/iu;

function result(
  decision: AcademicDecision,
  reasonCode: AcademicReasonCode,
  inputStatus: AcademicClassificationResult["inputStatus"],
  reason: string
): AcademicClassificationResult {
  return { decision, reason, reasonCode, inputStatus, classifierVersion: "academic-scope-v1" };
}

function normalize(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLocaleLowerCase("en-US");
}

function cleanScopeItem(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_SCOPE_ITEM_LENGTH) return undefined;
  const cleaned = normalize(value);
  return cleaned.length ? cleaned : undefined;
}

function validConfiguration(configuration: AcademicModerationConfiguration): boolean {
  if (configuration.enabled !== true) return configuration.enabled === false || configuration.enabled === undefined;
  if (configuration.subject !== undefined && (typeof configuration.subject !== "string" || configuration.subject.length > MAX_SCOPE_ITEM_LENGTH)) return false;
  if (configuration.permittedTopics !== undefined && !Array.isArray(configuration.permittedTopics)) return false;
  if ((configuration.permittedTopics?.length ?? 0) > MAX_SCOPE_ITEMS) return false;
  if ((configuration.permittedTopics ?? []).some((topic) => cleanScopeItem(topic) === undefined)) return false;
  return true;
}

function phraseMatch(text: string, phrase: string): boolean {
  const normalizedPhrase = normalize(phrase).replace(/[^\p{L}\p{N}+#]+/gu, " ").trim();
  if (!normalizedPhrase) return false;
  const paddedText = ` ${text.replace(/[^\p{L}\p{N}+#]+/gu, " ").trim()} `;
  if (paddedText.includes(` ${normalizedPhrase} `)) return true;
  const usefulTokens = normalizedPhrase.split(/\s+/u).filter((token) => token.length > 2 && !GENERIC_SCOPE_WORDS.has(token));
  if (usefulTokens.length >= 2) {
    const present = usefulTokens.filter((token) => paddedText.includes(` ${token} `)).length;
    return present >= 2;
  }
  return usefulTokens.length === 1 && paddedText.includes(` ${usefulTokens[0]} `);
}

function hasEducationalIntent(text: string): boolean {
  return EDUCATIONAL_INTENT.some((pattern) => pattern.test(text));
}

function hasCodeEvidence(text: string): boolean {
  return /```|\b(?:exception in thread|stack trace|syntaxerror|typeerror|referenceerror|cannot find symbol)\b/iu.test(text)
    || /\b(?:public static void main|function\s+[\p{L}_$][\w$]*\s*\(|(?:const|let|var)\s+[\p{L}_$][\w$]*\s*=|def\s+[\p{L}_][\w]*\s*\()/iu.test(text)
    || /(?:\b\w+\.java:\d+|\b\w+\.tsx?:\d+|\b\w+\.py:\d+)/iu.test(text);
}

function hasMathEvidence(text: string): boolean {
  const hasMathSymbol = /[∑∫√π∞≤≥≠≈±×÷]/u.test(text) || /\\(?:frac|sqrt|sum|int|pi)\b/u.test(text);
  const hasOperandsAndOperator = /(?:\b\w+\s*(?:\^|[=<>≤≥+*/−-])\s*[-\w(])/u.test(text)
    || /\b\d+\s*[+*/−-]\s*\d+/u.test(text);
  return hasMathSymbol || hasOperandsAndOperator;
}

function scopeEvidence(text: string, configuration: AcademicModerationConfiguration): boolean {
  const scopeTerms = [configuration.subject, ...(configuration.permittedTopics ?? [])]
    .map(cleanScopeItem)
    .filter((item): item is string => Boolean(item));
  return scopeTerms.some((term) => phraseMatch(text, term));
}

function configuredMathScope(configuration: AcademicModerationConfiguration): boolean {
  const terms = [configuration.subject, ...(configuration.permittedTopics ?? [])]
    .map(cleanScopeItem)
    .filter((item): item is string => Boolean(item));
  return terms.some((term) => /\b(?:math|mathematics|algebra|calculus|statistics|probability)\b/u.test(term));
}

function supplementaryScopeEvidence(text: string, context: AcademicClassifierInput["trustedCommunityContext"]): boolean {
  if (!context || typeof context !== "object") return false;
  const values: unknown[] = [context.name, context.category, ...(Array.isArray(context.tags) ? context.tags.slice(0, 10) : [])];
  return values.some((value) => {
    const term = cleanScopeItem(value);
    return Boolean(term && phraseMatch(text, term));
  });
}

function contextualFollowUp(text: string, recentMessages: readonly unknown[] | undefined, config: AcademicModerationConfiguration): boolean {
  if (!FOLLOW_UP.some((pattern) => pattern.test(text))) return false;
  if (!Array.isArray(recentMessages)) return false;
  return recentMessages.slice(-MAX_CONTEXT_MESSAGES).some((message) => {
    if (typeof message !== "string" || message.length > MAX_CONTEXT_MESSAGE_LENGTH) return false;
    const normalized = normalize(message);
    return scopeEvidence(normalized, config) && (hasEducationalIntent(normalized) || hasCodeEvidence(normalized) || hasMathEvidence(normalized));
  });
}

/** Classifies one user-authored message without I/O. */
export function classifyAcademicMessage(input: AcademicClassifierInput): AcademicClassificationResult {
  const configuration = input?.configuration;
  if (!configuration || configuration.enabled === false || configuration.enabled === undefined) {
    return result("ALLOW", "MODERATION_DISABLED", "VALID", "Academic-only moderation is not enabled for this Study Circle.");
  }
  if (configuration.enabled !== true || !validConfiguration(configuration)) {
    return result("WARN_ALLOW", "INVALID_CONFIGURATION", "INVALID", "This message is allowed while the Study Circle policy is checked.");
  }
  if (input.senderKind === "system" || input.senderKind === "bot") {
    return result("ALLOW", "NON_USER_MESSAGE", "VALID", "This message type is not subject to academic discussion checks.");
  }

  const subject = cleanScopeItem(configuration.subject);
  const topics = (configuration.permittedTopics ?? []).map(cleanScopeItem).filter((topic): topic is string => Boolean(topic));
  if (!subject && topics.length === 0) {
    return result("WARN_ALLOW", "INCOMPLETE_CONFIGURATION", "INVALID", "This message is allowed because this Study Circle's academic scope is not fully configured.");
  }

  if (typeof input.text !== "string") {
    return result("WARN_ALLOW", "INVALID_TEXT", "INVALID", "This message is allowed, but its text could not be checked reliably.");
  }
  if (input.text.length > ACADEMIC_CLASSIFIER_MAX_TEXT_LENGTH) {
    return result("WARN_ALLOW", "MESSAGE_TOO_LARGE", "INVALID", "This message is allowed, but it is too long for a reliable check.");
  }
  const text = normalize(input.text);
  if (!text) return result("WARN_ALLOW", "EMPTY_MESSAGE", "INVALID", "This message is allowed because there is no text to classify.");
  const greetingKey = text.replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (GREETINGS_AND_ACKNOWLEDGEMENTS.has(greetingKey)) {
    return result("ALLOW", "GREETING_OR_ACKNOWLEDGEMENT", "VALID", "Greetings and acknowledgements are welcome.");
  }
  if (contextualFollowUp(text, input.trustedRecentMessages, configuration)) {
    return result("ALLOW", "ACADEMIC_EVIDENCE", "VALID", "This follow-up is connected to the Study Circle's academic discussion.");
  }

  const inScope = scopeEvidence(text, configuration)
    || supplementaryScopeEvidence(text, input.trustedCommunityContext);
  const educational = hasEducationalIntent(text);
  const technical = hasCodeEvidence(text);
  const mathematical = hasMathEvidence(text);
  const resource = URL_PATTERN.test(text) && /\b(?:resource|documentation|tutorial|reference|notes|paper|lecture)\b/iu.test(text);
  const academicEvidence = (inScope || (mathematical && configuredMathScope(configuration)))
    && (educational || technical || mathematical || resource);
  const promotional = PROMOTION_MARKER.test(text) && (PROMOTION_ACTION.test(text) || URL_PATTERN.test(text));

  if (promotional && !academicEvidence) {
    return result("BLOCK", "PROMOTIONAL_SPAM", "VALID", "This message appears to be unrelated promotional content and was not sent.");
  }
  if (academicEvidence && promotional) {
    return result("WARN_ALLOW", "AMBIGUOUS_CONTENT", "VALID", "This message mixes study-related content with promotional language, so it was allowed for review.");
  }
  if (academicEvidence) {
    return result("ALLOW", "ACADEMIC_EVIDENCE", "VALID", "This message appears relevant to the Study Circle's academic scope.");
  }
  const meaningfulTokenCount = text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
  const isShortOrQuestion = meaningfulTokenCount <= 2 || /[?？]\s*$/u.test(text);
  if (inScope || educational || technical || mathematical || URL_PATTERN.test(text) || isShortOrQuestion) {
    return result("WARN_ALLOW", "AMBIGUOUS_CONTENT", "VALID", "This message may be relevant, but its connection to the Study Circle is unclear.");
  }
  return result(
    "BLOCK",
    "CLEARLY_UNRELATED",
    "VALID",
    "This message appears unrelated to the Study Circle's academic focus and was not sent. Please keep discussion focused on learning."
  );
}
