# Academic-Only Discussion: local readiness

Assessment date: 2026-10-15. This report records local checks only. No deployment, Stream Cloud configuration change, or live-provider test was performed.

Policy update: on 2026-10-25 the classifier was tightened so clear non-academic statements with enough content to classify (for example, “Let's watch a movie!”) return `BLOCK`; short messages and questions remain `WARN_ALLOW`. The verification results below are the earlier 2026-10-15 results and were not rerun after that policy change.

## Architecture and enforcement boundary

- The active implementation is the Node/Express backend under `backend/src`; `backend-java/` is a separate runtime and does not own the current community API or Stream webhook.
- Stream Chat remains the message source of truth. MongoDB stores policy configuration in the existing Community document (`academicModeration`); there is no separate moderation collection.
- The endpoint is `POST /webhooks/stream/before-message-send`. It is mounted ahead of `express.json()` in `backend/src/app.ts`. `backend/src/routes/stream-webhook.routes.ts` applies a bounded route parser and copies original bytes to `streamRawBody`. The moderation service verifies the original body and `x-signature` with the installed SDK's `verifyAndParseWebhook` before trusting payload fields.
- Scope is regular user-authored messages on `messaging` channels marked `studyConnectType: "community_group"`. The handler validates `communityId`, `groupId`, active/non-deleted/non-announcement group state, and the persisted `streamChannelId` association before loading that exact Community's settings. No browser-supplied configuration is used.
- `BLOCK` maps to the Stream structured HTTP 200 error response; `ALLOW` and `WARN_ALLOW` return HTTP 200 acceptance. Presence of this route alone does not enable it in Stream Cloud.

Provider references: [Before Message Send webhook](https://getstream.io/chat/docs/node/before-message-send-webhook/) and [application settings overview](https://getstream.io/chat/docs/node/app-setting-overview/). Confirm behavior and settings in the test application's current provider docs before live verification.

## Automated verification

Results below are actual local command outputs from 2026-10-15. The isolated authorization suite used process-local `TEMP` and `TMP` set to `D:\ComStudy\backend\.test-tmp`, plus permission for local loopback sockets. No meaningful assertions were skipped to get a pass.

| Area | Command | Result | Status |
|---|---|---:|---|
| Classifier, webhook service and route boundary, schema, validators | From `backend`: `npm exec vitest run tests/stream-academic-moderation.test.ts tests/stream-academic-moderation.route.test.ts tests/academic-classifier.test.ts tests/academic-moderation.model.test.ts tests/validators.test.ts` | 5 files, 47 passed | Pass |
| Database-backed settings authorization/API | From `backend`, with workspace `TEMP`/`TMP`: `npm exec vitest run tests/academic-moderation.integration.test.ts` | 1 file, 5 passed; MongoMemoryServer and actual API path ran | Pass with environment override |
| Frontend moderation section and composer failure handling | From `web`: `npm exec vitest run src/test/academic-moderation-section.test.tsx src/test/stream-message-composer-moderation.test.tsx` | 2 files, 13 passed | Pass |
| Storage regression | From `backend`: `npm exec vitest run tests/storage.test.ts` | 25 passed, 1 skipped (opt-in live B2 test) | Pass; live storage not tested |
| Backend TypeScript build | From `backend`: `npm run build` | Exit 0 | Pass |
| Frontend production build | From `web`: `npm run build` | Exit 0; Vite warned that the main minified chunk is about 5.77 MB (>500 KB) | Pass with existing chunk-size warning |
| Backend full ESLint | From `backend`: `npm run lint` | Failed with 44 existing lint errors across the repository | Failed baseline; no broad cleanup performed |
| Frontend full ESLint | From `web`: `npm run lint` | Failed with 1,084 errors and 50 warnings across the repository | Failed baseline; no broad cleanup performed |
| Targeted ESLint | `npx eslint` on classifier/webhook code and tests; `npx eslint` on frontend moderation/API/chat files | New moderation/classifier files and selected frontend files passed. Lint over all edited backend sources additionally reported five diagnostics in pre-existing legacy community controller/service lines outside the moderation hunks. | Targeted feature lint passes; full touched-backend set is limited by pre-existing findings |
| `git diff --check` | From repository root: `git diff --check` | Exit 0 | Pass; Git emitted fsmonitor IPC and LF/CRLF warnings |

Webhook tests generate SDK-verifiable signatures and mock provider behavior. They do not prove that Stream Cloud is configured or that a real provider rejected a message. Route-boundary tests exercise parser/controller/service boundaries without opening an HTTP socket; the database authorization suite exercises the actual settings API path.

Full-project lint is not clean: backend lint reports 44 errors and frontend lint reports 1,084 errors / 50 warnings. The narrower moderation files pass their targeted checks. The edited community controller/service also contain five lint diagnostics in older unrelated code regions; those were left unchanged in this hardening phase.

## MongoMemoryServer diagnosis

The installed `mongodb-memory-server` and `mongodb-memory-server-core` are 10.4.3 and selected the cached MongoDB 7.0.24 Windows x64 binary under Node v22.17.0 / win32 x64. A local MongoDB Server 8.0.4 binary also exists, but no binary swap was needed. MongoDB 7.0.24 starts and reports Windows 10 / 64-bit. In the AppContainer-selected temporary folder, WiredTiger failed to rename `WiredTiger.turtle.set` (`MoveFileExW: Access is denied`) and exited with internal `fassert` 50853. Evidence points to the temporary-path filesystem permission, not a demonstrated version or architecture mismatch.

Precreating a workspace temp directory and setting process-local `TEMP`/`TMP` allowed mongod startup. The sandboxed test then encountered `connect EACCES 127.0.0.1`; running the local suite with loopback permission allowed all five tests to pass. No global or production database configuration changed; no cache or database was deleted or modified. The test-only folder is not a production DB path.

Other previously reported test blockers: the storage regression was a test-fixture defect—the cloud-preview mock omitted `extractCloudKey`, which `ResourceService` calls. The fixture now supplies that method, and the storage test passes (the opt-in B2 test remains skipped). Upload-route socket tests' `connect EACCES` is consistent with the sandbox's local socket restriction; no production route behavior was changed to hide it. Full backend and frontend test suites were not run; focused moderation and storage suites listed above were run instead.

## Authorization result

Database-backed API tests cover platform `ADMIN`, persisted owner, qualifying active community-scoped `OWNER`/`MODERATOR`, regular member, unrelated user, another community's moderator, removed/inactive and suspended moderator, global `MODERATOR`, global `COMMUNITY_ADMIN`, unauthenticated requests, forged token role, client-supplied role, protected fields, and invalid settings. Current database identity/membership is authoritative. Member policy reads remain safe; community-detail serialization does not return the admin configuration; missing optional configuration remains compatible. See `backend/tests/academic-moderation.integration.test.ts` and related model/validator tests.

## Enforcement coverage

“Hook boundary” means an ordinary provider message send can reach the configured Stream hook; it does not imply binary inspection, edit interception, or live verification.

| Operation | Expected hook coverage | Verified status | Limitation |
|---|---|---|---|
| Regular text sends in current Study Circles | In scope | Service and boundary tests pass; no live provider test | Requires Stream setting; outages/timeouts can fail open |
| Thread replies | Expected as ordinary channel sends | Not separately provider-verified | No live Stream test |
| Message edits | Not established | Not verified | Before-send hook does not prove edit interception |
| File attachments | Text envelope may be sent through hook | Partial | Binary/file content and URL are not inspected; attachment-only text is allowed by invalid-input policy |
| Images | Text/caption envelope may be sent through hook | Partial | Image pixels are not inspected |
| GIFs | Expected ordinary send | Not separately provider-verified | Media itself is not classified; empty text remains allowed |
| Polls | Expected if sent as ordinary channel message | Not separately provider-verified | Poll payload path is not live-tested |
| Forwarded messages | Expected if sent as ordinary channel message | Not separately provider-verified | Forward path is not live-tested |
| Study-session cards | Expected if sent as ordinary channel message | Not separately provider-verified | Structured card content is not semantically classified |
| Call summaries | Excluded by app flow | Source verified | `postCallSummaryToChannel` posts to a `messaging` DM channel; DM metadata is excluded |
| Direct messages | Excluded by design | Source/service boundary tests | `dm` metadata; no live test |
| Meeting chat | Excluded by design | Source/service boundary tests | `study_meeting` metadata is out of scope |
| Announcements | Excluded by design | Service tests | Announcement groups are filtered |
| Legacy `community` channels | Excluded unless a verified current group association is established | Service tests | No broadening based on legacy metadata alone |

Frontend local classification is not authoritative. No confirmed browser `WARN_ALLOW` signal is provided, so the UI does not claim an ambiguous warning. Composer tests cover a confirmed rejection retaining draft and uploaded attachment state. Alternate message paths and provider behavior still require real verification. DMs and meeting chats are intended to retain existing behavior.

## Failure behavior

The application's HTTP response and Stream's final send outcome are distinct. The documented hook contract fails open on non-2xx responses and timeout/unavailable endpoint. An on-time structured rejection is expected to block; no strict fail-closed guarantee is claimed.

| Condition | Application response | Stream implication |
|---|---|---|
| Successful `ALLOW` / `WARN_ALLOW` | HTTP 200 acceptance | Accepted by hook |
| Successful `BLOCK` | HTTP 200 structured error | Documented rejection if received and honored |
| Policy absent or disabled | HTTP 200 acceptance | Message proceeds |
| Invalid signature | HTTP 401 | Non-2xx may fail open |
| Malformed, oversized, unsupported body | HTTP 400 / 413 / 415 | Non-2xx may fail open |
| Unverifiable group/community association | HTTP 200 pass-through; no other community policy substituted | Message may proceed unmoderated |
| MongoDB or unexpected classifier/application failure | Generic HTTP 503 | Provider may fail open |
| Timeout or endpoint unavailable | No timely response | Provider may continue the send |

Strict fail-closed behavior would require a separately approved design that routes all relevant client sends through a trusted backend relay and restricts direct sends, with coverage for uploads, edits, retries, polls, forwards, and structured messages. No relay is implemented.

## Future Stream Chat Cloud verification checklist

Run only later in a dedicated test Stream application and secured, publicly reachable HTTPS test environment. Do not expose a workstation or use production data.

1. Host the Node backend in the secured test environment at `https://<test-backend-host>` and verify `POST https://<test-backend-host>/webhooks/stream/before-message-send` is reachable over HTTPS.
2. In the Stream test application's server-side application settings, set `before_message_send_hook_url` to that endpoint. Confirm current timeout/retry settings in official docs; the route does not self-register.
3. Keep `STREAM_API_SECRET` and all credentials exclusively in backend configuration. Use placeholders in notes; never put secrets in browser code, fixtures, or logs.
4. Use a dedicated test community and accounts; verify its persisted group/community/channel association and non-production data.
5. Enable academic moderation for that community and verify the saved subject and topics.
6. Send an ordinary relevant academic question; verify delivery and a valid signed hook request in redacted telemetry.
7. Send a clear non-academic statement such as “Let's watch a movie!” and a clearly unrelated promotion; verify the actual provider rejection, no recipient delivery, and the sender draft remains available to edit.
8. Disable moderation and repeat both messages; verify expected acceptance.
9. Verify DMs and study meeting chats remain unaffected.
10. Inspect redacted server/provider diagnostics; avoid logging secrets, signatures, full message bodies, and attachment URLs.
11. Record date/time, test app/environment, channel type, enabled state, observed sender and recipient outcomes, and deviations. Local mocks do not count as provider verification.

Live-provider verification: **not performed**. No public endpoint, deploy, or Stream Cloud setting was changed in this phase.
