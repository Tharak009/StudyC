# Academic classifier policy

The backend `classifyAcademicMessage` function is a deterministic heuristic, not a judgment about a student's intent. It returns `ALLOW`, `WARN_ALLOW`, or `BLOCK` together with a stable reason code and a short student-safe explanation. It performs no database, Stream Chat, logging, or network operations.

## Trusted inputs and compatibility

The caller resolves the persisted community configuration and may provide bounded context from trusted stored community metadata. Client-supplied subject, topics, enabled flags, roles, and prior classification results are not policy inputs. Missing or explicitly disabled configuration returns `ALLOW`. Enabled configuration without a usable subject or permitted topic returns `WARN_ALLOW`; it never activates a scope inferred from community metadata. The current maximum message text size checked by the classifier is 5,000 characters. Empty, non-text, and oversized inputs return `WARN_ALLOW` with `inputStatus: INVALID`, rather than being treated as evidence of unrelated content.

## Evidence and decisions

Configured subject and permitted topics are primary scope evidence. Exact phrase and token-boundary matching avoids substring accidents, and generic words do not independently establish a scope match. Educational intent, structured code/error evidence, mathematical notation, or a resource reference can support a scope match. Existing community name/category/tags are supplementary and trusted-contextual only; description is not used as a policy source. A matching scope term without supporting evidence remains ambiguous.

Greetings and acknowledgements are allowed. Short questions, contextual follow-ups without trusted academic context, unknown terms, and URLs alone are allowed with `WARN_ALLOW`. A follow-up can be `ALLOW` when one of at most three bounded trusted recent messages establishes both community scope and academic evidence. No context is fetched by this function.

`BLOCK` applies to either (1) messages containing both a recognizable promotion marker and a promotional call to action or URL, without sufficient academic evidence, or (2) messages with no academic, technical, educational, mathematical, or resource evidence after the configured scope checks. The second rule catches clear off-topic statements such as casual plans, including “let's watch a movie.” Greetings and acknowledgements are explicit harmless exceptions; short or otherwise ambiguous messages remain `WARN_ALLOW`. Academic evidence mixed with promotional evidence remains `WARN_ALLOW` because a deterministic heuristic cannot confidently infer intent. `WARN_ALLOW` always remains allowed; callers must never map it to a rejection.

## Limits

The implementation uses bounded text and context lengths and fixed regular expressions; it does not run user-provided patterns or rules. It does not inspect attachment contents, link destinations, images, or the truth of a user's context. Slang and indirect advertising can be missed; legitimate educational promotions may be classified as ambiguous. The Node/Express Stream Before Message Send integration invokes this classifier for verified, current Study Circle group channels when the persisted community setting is enabled. `BLOCK` maps to Stream's structured error response; `ALLOW` and `WARN_ALLOW` are accepted. This application path is active only after the Stream application is configured with `before_message_send_hook_url`. Stream may fail open when the hook is unavailable, returns non-2xx, or times out, so this is not strict fail-closed enforcement. The integration classifies message text; it does not inspect binary attachment contents, and edit interception or other provider operations are not verified.
