# StudyConnect experimental chat final review

## Executive summary

Stream Chat should remain the primary messaging provider. Continue developing the experimental provider as a single-instance pilot for named, allowlisted test accounts and synthetic or approved test data. Prepare a migration plan for review after the rollout blockers are resolved. The current review authorizes no cutover.

The experimental provider covers the pilot's two messaging workspaces, durable mutations, and private attachments. Readiness for real campus data depends on attachment scanning, device verification, and operational evidence. The post-Phase 10 resource decision and implementation are recorded below. Existing Stream-backed calls, meetings, and other out-of-pilot workflows require explicit ownership in any future migration.

The coordinated readiness program includes local load and narrow viewport checks, synthetic-only migration planning, and a later two-process follow-up. The follow-up verified cross-process DM/group change hints through MongoDB change streams and atomic shared chat/upload limits. Cross-instance typing, cleanup-worker ownership, physical mobile devices, real pilot attachment impact, managed scanner operations, live Stream parity, and migration remain unverified. See [the readiness program report](EXPERIMENTAL_CHAT_READINESS_PROGRAM.md).

The subsequent synthetic Stream-style import/handoff rehearsal passed against a disposable local replica set. It verified current experimental model mappings and access boundaries using an approximation of documented provider fields, plus test-only ownership and rollback reconciliation. It did not capture or call a Stream export, validate actual exported payloads, or change application provider routing. See [the synthetic migration rehearsal report](EXPERIMENTAL_CHAT_MIGRATION_REHEARSAL.md). Real migration and rollback remain NOT VERIFIED.

| Deployment stage | Readiness | Basis |
|---|---|---|
| Local development | VERIFIED for tested browser/chat workflows, isolated backup/restore, and bounded two-process coordination checks | Chrome 157 and Edge 157 E2E passed with synthetic accounts and disposable MongoDB. Two independent backend processes shared committed chat data, mutations and private attachments; MongoDB change-stream hints and shared message/upload rate limits passed; restart recovery passed. Typing remains process-local. Native restore and metadata index rebuild passed against disposable MongoDB 8.0.4. Physical devices remain unverified. |
| Controlled experimental pilot | PARTIALLY VERIFIED | Allowlisted accounts, approved data, one instance and known integration limitations. |
| Expanded campus testing | BLOCKED | Scanner operations owner is unassigned and no signature-age threshold is approved; historical clean-only impact is unquantified; physical-device testing is incomplete; cross-instance typing, cleanup ownership, and capacity/restart behavior need more verification. Synthetic custom-signature detection verifies this application path but not broad malware coverage. |
| Production deployment of the experimental provider | BLOCKED | The current gate excludes production. Local cross-instance hints and shared request budgets passed, but multi-instance operations, failover, sustained load, typing, cleanup ownership, scanner operations and recovery objectives remain unverified. |
| Replacing Stream Chat | BLOCKED | Feature gaps, live-provider parity, export rehearsal, historical identity mapping and rollback remain open. |

### ClamAV readiness update — November 18, 2026

Real ClamAV 1.5.4 clean-file scanning, scanner-outage denial, and harmless synthetic custom-signature detection through the actual GridFS route are verified in isolated data. StudyConnect rejected the infected verdict and purged the disposable fixture without creating a message or change. EICAR detection is **NOT VERIFIED** and was not retried. The historical metadata audit was **NOT RUN** because no authorized pilot database was identified. Mandatory scanning in the normal runtime is **DISABLED**. Signature freshness has no approved maximum age or automatic monitoring, and scanner operations ownership is **UNASSIGNED**. See [the ClamAV guide](EXPERIMENTAL_CHAT_CLAMAV.md) for exact evidence and activation blockers.

### MongoDB backup and restore rehearsal — November 18, 2026

**VERIFIED for the disposable local rehearsal; NOT VERIFIED for production recovery.** MongoDB Database Tools 100.20.1 were downloaded from MongoDB’s official fastdl source and their ZIP SHA-256 matched MongoDB’s official Download Center value. The tools created a 46,072-byte logical dump and restored it into a distinct empty one-node MongoDB 8.0.4 replica set. The fixture included 13 collections, 2 conversations, 4 pre-restore messages, 5 attachment metadata rows, 4 GridFS files/chunks, and 34 indexes. Document and index definitions matched; GridFS byte lengths and SHA-256 digests matched. Restored API checks verified DM/group reads, group membership denial, authorized attachment download and unrelated-account denial, a committed post-restore DM at the next sequence, idempotent replay, and mutation recovery. Latest run: 169 ms dump, 659 ms data restore, 1,219 ms for restored API checks, 12.278 seconds total. These are single-run synthetic fixture measurements only.

**Native-index restore diagnostic:** three asynchronous native restores completed in 2,270, 2,945, and 2,689 ms with matching GridFS chunks indexes. A synchronous `spawnSync` diagnostic timed out twice at 30 seconds; the low-level reason remains unproven. The data-only metadata-rebuild fallback also passed. Application checks are local, not proof of production RPO/RTO, encryption, retention, or disaster recovery. No remote, pilot, or production database was contacted. See [the detailed backup/restore guide](EXPERIMENTAL_CHAT_BACKUP_RESTORE.md).

### Two-instance backend reliability check — November 18, 2026

**PARTIALLY VERIFIED; multi-instance deployment BLOCKED.** Two independent Node backends on loopback shared a disposable MongoDB 8.0.4 replica set. DM/group sends, concurrent sequences, idempotent retries, replies/threads, edits, deletes, reactions, authorization revocation, attachment access, concurrent cleanup, and restart/reconnect recovery passed. MongoDB change streams relay content-free conversation/sequence hints; each receiving process reauthorizes local recipients. Three observed DM hint latencies were 242 ms, 79 ms and 78 ms. Atomic MongoDB rate counters returned two 429s from 62 message attempts split across processes and two 429s from 18 upload attempts; a mixed 31-REST/30-Socket.IO cross-instance probe committed 29 socket messages and rejected one at the shared write limit. Rejected REST message attempts left no message or sequence change. Typing remains process-local. The latest run measured 59 ms initial send, 558 ms for eight concurrent sends, 84 ms commit-to-other-process read, 164 ms membership revocation observation, and 2,193 ms instance restart/reconnect. These are small synthetic fixture observations. See [two-instance findings and limits](EXPERIMENTAL_CHAT_RELIABILITY.md#two-instance-experimental-chat-verification-november-18-2026).

### Browser and device compatibility — November 18, 2026

| Environment | Status | Evidence and scope |
|---|---|---|
| Google Chrome 157.0.8103.79, Windows 10 Home Single Language 26H2 (build 26300) | **VERIFIED — automated headless browser** | Six isolated E2E journeys passed: two-user DMs with reply/read/reaction/edit/delete and refresh/reconnect recovery; community group navigation, thread, academic policy acceptance/block, muted and removed membership, logout/account switch; synthetic-microphone voice recording and playback; PNG/PDF/TXT attachment flows; cancellation/retry; 60-second timer stop path. A new narrow viewport check passed at 390×844 and 844×390. |
| Microsoft Edge 157.0.4341.60, same Windows build | **VERIFIED — automated headless browser** | The same six journeys plus the 390×844 and 844×390 narrow viewport check passed using Edge's installed executable and temporary profile. |
| Firefox | **NOT TESTED** | No Firefox executable was found in the checked standard install locations or PATH; the existing browser harness supports installed Chromium-family executables only. No browser was installed. |
| Android Chrome, iOS Safari, desktop Safari | **NOT TESTED** | No device or suitable browser automation target was available. |
| Physical microphone | **NOT TESTED** | Browser E2E used Chromium's synthetic microphone flags. It proves the Web API flow and WAV conversion, not physical microphone capture, permission behavior on hardware, or acoustic quality. |
| Narrow portrait and landscape viewport emulation | **VERIFIED — automated check** | Chrome and Edge each kept the DM composer and Send control within 390×844 and 844×390 viewports without document horizontal overflow. This is viewport emulation, not mobile device verification. |
| Image/document HTML file inputs, Chrome and Edge | **VERIFIED — automated browser input** | The CDP harness set synthetic PNG, PDF and UTF-8 TXT files on the real hidden HTML inputs, triggering the existing React `change` handlers and upload route. Filenames/previews, progress, staging, message persistence, recipient access, download bytes, and refresh/reconnect recovery passed. The recipient was disconnected before commit and recovered one message with its attachments afterward. An unrelated eligible account received HTTP 403. The native Windows file-picker dialog was **NOT TESTED**. |
| Attachment upload cancellation and retry, Chrome and Edge | **VERIFIED — automated browser input** | A throttled synthetic TXT upload was canceled before it became claimable; no READY/ATTACHED record existed. Retrying created one committed message with one attached file. This verifies the app input and upload path, not behavior in the native Windows picker. |
| Voice recording cap, Chrome and Edge | **PARTIALLY VERIFIED — controlled timer** | The browser test observed the component register its 60,000 ms stop timer, scaled that callback to 3 seconds, confirmed recording remained active near the scaled boundary, then observed automatic stop, synthetic track release, WAV preview/send, and recipient playback. A 61-second WAV was rejected by the real test route (HTTP 415); backend format tests accept a structurally valid 60-second WAV and reject 61 seconds. The browser did **not** record for 60 wall-clock seconds, so exact real-time cap timing remains unverified. |
| Recording cancel, conversation switch, logout and unmount cleanup, Chrome and Edge | **VERIFIED — synthetic microphone** | Canceling an active recording ended its synthetic tracks and created no message. Switching conversations and navigating away/logging out during recording also called track stop; no draft message was sent. Existing permission-denial component tests passed. |

No reproducible application defect was found. The browser test additions live in the existing E2E harness; no application source or authorization behavior changed. Chrome and Edge each passed six isolated tests. File inputs were populated through CDP `DOM.setFileInputFiles`, so the browser received actual `File` objects and ran the existing input handlers, but no native Windows chooser dialog was opened. PDF download bytes matched the synthetic source fixture; the backend route returned 403 for an unrelated account. Cancel/retry left no claimable canceled file and one attachment on the successful retry. The voice cap test accelerated the registered 60,000 ms callback to avoid a flaky one-minute sleep; it confirms timer wiring and stop cleanup, not elapsed-time accuracy on real hardware. The backend WAV parser separately accepts a valid 60-second file and rejects a 61-second file. Frontend component verification passed 37 tests; the focused backend regression selection passed 87 tests. The production builds passed; Vite retains its existing large-chunk warning. Targeted ESLint and Git whitespace checks passed.

#### Manual checklist for Android, iOS, and physical microphones

Run with two eligible test accounts and synthetic community data. Use the HTTPS test environment required by mobile `getUserMedia`; do not use production data or real Stream/LiveKit conversations.

1. **Sign-in and authorization:** Sign in, open Experimental Chat, confirm the access and socket states, then sign out and switch accounts. Confirm the previous account's messages and drafts are not visible. Use an account without group membership and a removed member to confirm protected history and posting are denied.
2. **Portrait and landscape:** Open a DM and a community group in both orientations. Confirm the navigation, message list, reply/thread panel, attachments and composer fit the viewport without horizontal page scrolling. Rotate while a thread is open and while the keyboard is visible.
3. **Touch and scrolling:** Scroll older history and back to latest, open/close a thread, use message actions and reaction controls, and verify taps do not require hover. Confirm the on-screen keyboard does not cover the composer or send controls; dismissing it should leave the same conversation selected.
4. **Images and documents:** Select a supported PNG/JPEG/WebP image and PDF/TXT document using the platform picker. Confirm the image preview and filename, remove a draft, stage again, observe progress, cancel and retry, then send. Download as a current participant; repeat with an unrelated account and expect denial. Do not test unsupported formats as if they were accepted.
5. **Microphone:** Grant permission only after tapping Record. Record a short note, stop it, preview playback, attach/send, and play the received note in the second account. Confirm the microphone indicator stops after stop/cancel, navigate away, and repeat after denying permission to confirm the error is understandable. Observe the 60-second stop behavior with a test recording if policy permits.
6. **Backgrounding and interruption:** Start a recording, background the app, and return; confirm capture stops and only an unsent preview remains. While chatting, switch Wi-Fi/mobile data or briefly enable airplane mode, restore connectivity, wait for reconnection, and confirm committed messages/mutations recover once without duplicate bubbles.
7. **Account and access changes:** Remove the test member or sign out while a group is open. Confirm the view and cached history clear, the composer is unavailable, and reconnect does not restore revoked content.

Record device model, OS version, browser version, orientation, microphone type, permission choice, and each observed result. Until these checks are run on actual devices, mobile layout, mobile file pickers, physical microphone capture, and background/resume behavior remain **NOT VERIFIED**.

#### Reproduction commands

The browser bundle is built with blank provider frontend settings and served only by the local isolated test app:

```powershell
# From D:\ComStudy
$env:DOTENV_CONFIG_PATH = Join-Path (Get-Location) 'backend/.test-tmp/no-dotenv'
$env:STORAGE_MODE = 'LOCAL'
$env:B2_ENABLED = 'false'
Remove-Item Env:EXPERIMENTAL_CHAT_CLAMD_PORT -ErrorAction SilentlyContinue
node web/scripts/build-experimental-e2e.mjs

# From D:\ComStudy\backend; repeat once with each installed executable path.
$env:DOTENV_CONFIG_PATH = Join-Path (Get-Location) '.test-tmp/no-dotenv'
$env:STORAGE_MODE = 'LOCAL'
$env:B2_ENABLED = 'false'
$env:EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = 'false'
Remove-Item Env:EXPERIMENTAL_CHAT_CLAMD_PORT -ErrorAction SilentlyContinue
$env:EXPERIMENTAL_CHAT_BROWSER = 'true'
$env:EXPERIMENTAL_BROWSER_BINARY = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat.browser.test.ts
$env:EXPERIMENTAL_BROWSER_BINARY = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat.browser.test.ts

# From D:\ComStudy\web
node ../node_modules/vitest/vitest.mjs run src/test/experimental-chat.test.tsx src/test/experimental-direct.test.tsx src/test/experimental-voice.test.tsx

# From D:\ComStudy\backend
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat.test.ts tests/experimental-community.integration.test.ts tests/experimental-direct.integration.test.ts tests/experimental-group-messaging.integration.test.ts tests/experimental-clamd.test.ts tests/experimental-attachment-files.test.ts
```

The browser runs use temporary profiles, synthetic users and attachment files, a disposable MongoDB replica set, fake microphone input, and loopback fixture servers. They do not load the normal `.env`, connect to remote MongoDB, or contact Stream/LiveKit. The test-only HTTP upload configuration had no clamd endpoint and mandatory scanning disabled; this did not change `backend/.env`. Production builds used `npm run build -w backend` and `npm run build -w web`. Targeted lint used each workspace's existing ESLint config against the browser helper/tests and focused frontend tests; the working-tree check was `git -c core.fsmonitor=false diff --check`.

## Architecture and operating boundaries

The custom React workspace uses `/experimental/chat`, Express routes under `/api/experimental-chat/v1` and the `/experimental-chat` Socket.IO namespace. JWT, active account, allowlist, DM block, community membership and lifecycle checks are server-authoritative. The same send service serves REST and sockets. Conversation state, attachment claims and durable changes commit with the message in a MongoDB transaction. The UI treats a successful acknowledgement as **Saved** and uses read state separately. Content-free socket hints prompt authorized reads of the mutation feed. GridFS bytes are private and staged separately from the message transaction. A scanner adapter may evaluate staged files before distribution. The independent Stream/LiveKit configuration remains outside the experimental architecture. [Architecture and operation](EXPERIMENTAL_CHAT.md)

The pilot requires a writable MongoDB replica set or transaction-capable sharded cluster, majority write concern, permission to create experimental indexes, and access to the private GridFS bucket. Deployment also needs tested backups and restore, disk and pool monitoring, bounded transfer capacity, and a way to observe stuck leases, scan backlog and authorization errors without retaining chat contents. Current shared request budgets and change hints depend on MongoDB availability; typing, connection limits, transfer concurrency and socket maps remain process-local. For multiple instances, test sticky sessions if polling is enabled, change-stream restart/token expiry and a designated cleanup worker. The mutation feed remains the recovery authority. [Phase 9 scaling analysis](EXPERIMENTAL_CHAT_RELIABILITY.md#multi-instance-plan)

## Functional verification matrix

Each row lists implemented behavior and the automation that exercises it. **Browser** means an automated headless journey on the actual application bundle, subject to the outcome table below. **API** covers real handlers and disposable databases. **Component** covers mocked network or browser APIs. No interactive human verification was performed in this phase. The outcome table records the browser and regression results rather than inferring a pass from implementation.

**Evidence paths**

- **Browser** [experimental-chat.browser.test.ts](../backend/tests/experimental-chat.browser.test.ts)
- **DM** [experimental-direct.integration.test.ts](../backend/tests/experimental-direct.integration.test.ts) and [direct-service.ts](../backend/src/modules/experimental-chat/direct-service.ts)
- **Group** [experimental-group-messaging.integration.test.ts](../backend/tests/experimental-group-messaging.integration.test.ts) and [experimental-community.integration.test.ts](../backend/tests/experimental-community.integration.test.ts)
- **Access** [experimental-chat.test.ts](../backend/tests/experimental-chat.test.ts), [access.ts](../backend/src/modules/experimental-chat/access.ts) and [socket.ts](../backend/src/modules/experimental-chat/socket.ts)
- **UI** [experimental-direct.test.tsx](../web/src/test/experimental-direct.test.tsx) and [experimental-chat.test.tsx](../web/src/test/experimental-chat.test.tsx)
- **Files** [experimental-attachment-files.test.ts](../backend/tests/experimental-attachment-files.test.ts), [experimental-voice.test.tsx](../web/src/test/experimental-voice.test.tsx) and [attachment-service.ts](../backend/src/modules/experimental-chat/attachment-service.ts)

| Feature | Implementation and automated evidence | Observation or limitation to carry forward |
|---|---|---|
| Start a DM | Implemented. Browser and DM verify create/open and concurrent attempts. | One conversation per eligible participant pair. Peer selection uses a StudyConnect ID. |
| Load existing DMs | Implemented. Browser and DM verify inbox and selecting an existing conversation. | Inbox shows a safe peer projection and filters restricted peers. |
| Send DM text | Implemented. Browser and DM exercise Socket.IO and REST. | Successful acknowledgement follows persistence. |
| Receive DM text | Implemented. Browser and DM exercise two subscribers. | Hints contain a cursor hint and no content. Client reads durably. |
| Preserve history across refresh | Implemented. Browser and UI check canonical history, including a tombstone and a committed pending send. | Uncommitted drafts live in memory. |
| Inbox and history pagination | Implemented. DM verifies bounded cursors and UI exercises older messages. | Cursor belongs to its account or conversation. No human multi-page review. |
| Ordering | Implemented. DM and Group verify concurrent unique sequences, Browser checks final message count. | The per-conversation counter serializes writes. |
| Self-DM prevention | Implemented. DM checks rejection. | API and storage enforce pair invariants. |
| Bidirectional block | Implemented. DM and Access verify both directions and a concurrent block. | Final checks define the commit boundary. |
| DM isolation | Implemented. DM and Access reject unrelated, ineligible and blocked accounts. | After logout, access JWT expiry or account/password revocation bounds copied-token use. |
| Community and group discovery | Implemented. Browser, Group and UI. | Only available groups of eligible memberships are listed. Announcements are excluded. |
| Group access and initialization | Implemented. Browser and Group verify group association, access and one record under concurrency. | No membership or Stream provisioning side effects. |
| Group sending | Implemented. Browser and Group exercise authorized users and cross-room isolation. | Uses persisted policy and existing membership rules. |
| Muted membership | Implemented. Browser and Group verify readable history, disabled composer and denied writes. | Group access is distinct from posting. |
| Moderators | Implemented. Group exercises scoped deletion and denial of out-of-scope actions. | Global role alone grants no experimental group membership. |
| Membership revocation | Implemented. Browser, Group and UI exercise access removal and cache cleanup. | Periodic notices and fresh operation checks have separate timing. |
| Deleted or archived group | Implemented. Group denies access and rolls back an in-flight send when archival is observed in time. | No retroactive rollback of committed messages. |
| Quoted replies | Implemented. Browser, DM and UI verify reply display and recovery. | Cross-conversation references are rejected. |
| One-level threads and counts | Implemented. Browser, DM and Group. | Flat thread pagination separate from timeline. Thread survives a deleted root. |
| Thread page cursors | Implemented. DM verifies server boundary. | Browser journey uses one page. |
| Editing and revision conflicts | Implemented. Browser exercises convergence. DM and UI exercise stale edit handling. | Authors with posting access can edit, and group edits are moderated again. |
| Delete and moderator delete | Implemented. Browser verifies author delete and reload. Group verifies scoped moderator authorization. | Tombstone replaces message text and hides attachment access. |
| Reactions | Implemented. Browser and DM verify cross-session counts and idempotent change recovery. | Fixed emoji set and revision ordering. |
| Read receipts | Implemented. Browser, DM and UI. | DM visible-reading indication. Groups expose own position without a participant roster. |
| Typing | Implemented. DM and UI exercise expiry, cleanup and isolation. | Best effort, current room only, no persistence or cross-node relay. |
| Image uploads and preview | Implemented. DM verifies storage and authorized transfer. UI exercises image controls. | No SVG or active document rendering. |
| Document uploads | Implemented. DM, Group, Files and UI. | PDF and UTF-8 TXT only. Download only. |
| Voice recording and playback | Implemented. Browser with synthetic capture, DM stores WAV, Files and UI exercise unhappy paths. | Device matrix below. |
| File validation | Implemented. Files and DM exercise invalid signatures, MIME, sizes, duration, and format-specific bounds. | Structural validation does not establish benign content. |
| Attachment access and download | Implemented. DM checks pending/other user/other conversation/revocation/tombstone and stream cleanup. UI checks authorized Blob rendering. | Previously delivered bytes remain with the client. |
| Staging and claim | Implemented. DM exercises ownership, one-time claim and rollback. | Ready staging expires after one hour. Bytes remain separate from the MongoDB transaction. |
| Cancel and retry upload | Implemented. DM and UI cover interruption, failed storage and retry. | An interrupted staging key may require a fresh upload. |
| Cleanup | Implemented. DM covers expired lease, two workers, partial GridFS chunk and protection of live links. | One-worker operating model pending multi-instance testing. |
| Attachment recovery | Implemented. DM and UI load committed references and remove deleted controls. | Byte access reauthorizes each new download. |
| Reconnection and missing hints | Implemented. Browser and DM recover via persisted state under offline, latency and lost-response conditions. | A lost socket never proves delivery. |
| Duplicate sends and reordered hints | Implemented. DM checks one persisted message per retry key. Browser and UI reorder hints. | Reusing a key for a different payload conflicts. |
| Out-of-order or late state | Implemented. UI combines revisions/tombstones and aborts old views. Browser refresh checks deleted text stays absent. | Browser test does not inject reordered HTTP bodies. |
| Transaction rollback and restart | Implemented. DM injects failures before commit and verifies recovery after transport replacement and isolated database restart. | No multi-node failover or abrupt production termination test. |
| Account switching and authorization change | Implemented. Browser, UI, DM, Group and Access verify scoped data or rejection. | Revocation takes effect at each fresh authorization check. |

## Security and academic moderation

The REST and namespace tests cover unauthenticated and expired JWTs, ineligible and suspended accounts, guessed conversation IDs, cross-community group association, strict input validation and sender identity, author edits/deletes, moderator scope, blocking, and subscription and membership revocation. Attachment ownership, private streaming, invalid cursors, oversized inputs, and shared REST/socket write limits are exercised by the DM and Files suites. React renders text rather than HTML, previews approved images and WAV using authenticated Blob requests, and requires a separate download for documents. A fresh permission check precedes protected reads and hints. A final read of current authorization or policy occurs before commit, leaving a narrow race after that read. Already-started downloads and previously delivered data remain outside revocation.

The policy source is the persisted community document. `ALLOW` and `WARN_ALLOW` both save, while `BLOCK` leaves no persisted message, edit, change or hint. Group tests cover ordinary messages, quoted and threaded replies, edits, attachment captions, REST/socket parity, exact retries, disabled policy, and invalid enabled policy. Invalid enabled configuration denies new group writes. An exact retry rechecks access and returns the original committed record, without a new classification-triggered insert. Direct messages do not use group policy. Attachment-only messages follow the empty-text allowance for a usable policy. Image pixels, document contents and voice audio are outside academic classification. [Group policy adapter](../backend/src/modules/experimental-chat/group-policy.ts)

### Defect corrected

The legacy Stream community-channel discovery API checked only lowercase `private` before permitting listing and provisioning. The database also stores `PRIVATE` and `INVITE_ONLY`. The route now uses StudyConnect's existing private-visibility helper, so a non-member gets HTTP 403 before any provider operation for all three forms. The regression checks the denial and confirms that the offline transport was never called. This finding concerns channel metadata and provisioning. It does not establish exposure of message transcripts through Stream's own access checks. The provider, client routing, LiveKit and meeting handling stay in place. [Stream service](../backend/src/services/stream.service.ts) and [offline channel tests](../backend/tests/stream-channels.test.ts)

The legacy Stream token and channel tests previously depended on environment credentials. They now use the installed SDK for local token signing and method/response handling, with an in-process Axios adapter limited to fixture routes. This verifies StudyConnect identity, channel IDs, provisioning intent and access control while leaving hosted provider behavior outside the exercise. [Offline SDK fixture](../backend/tests/helpers/offline-stream.ts)

## Attachments, scanning and voice

The pilot allows JPEG, PNG, WebP, PDF, UTF-8 TXT and 16 kHz mono PCM WAV up to 60 seconds. Each file is limited to 8 MiB, with four per message and eight staged per account. Files are signature- and structure-checked with processing limits. Scan state is separate. The ClamAV loopback adapter must consume the complete bounded stream within 15 seconds before it can return `CLEAN`. In required mode, a missing scanner denies staging and claims and new downloads require `CLEAN`. An isolated Windows ClamAV 1.5.4 session verified clean-file staging, authorized access and outage denial. The daemon was stopped, pilot activation remains pending, and the other expanded-campus blockers remain open. [Scanner setup and verification](EXPERIMENTAL_CHAT_CLAMAV.md)

| Environment | Evidence |
|---|---|
| Windows headless Chrome 157.0.8103.79 | Phase 10 recorded a synthetic microphone, converted to WAV, persisted in GridFS and played the authorized file in another browser context. |
| Windows headless Edge 157.0.4341.60 | Phase 10 recorded a synthetic microphone, converted to WAV, persisted in GridFS and played the authorized file in the foreground peer context. An earlier run timed out in the browser debugger. The rerun explicitly foregrounded the recipient and checked playback time advancement. |
| Firefox, Desktop Safari, Android Chrome, iOS Safari | Unverified. No matching browser/device was exercised. |
| Physical microphone devices | Unverified. Fake microphone coverage cannot establish hardware compatibility. |

On each pending device, test permission allow and deny, manual stop and the 60-second cap, preview and play/pause, background or interrupted recording, microphone-track release, canceled upload, reconnect and remote playback. Record OS/browser version and whether capture used a physical device. [Phase 9 voice checklist](EXPERIMENTAL_CHAT_RELIABILITY.md#pilot-rollout-blockers)

## Stream Chat comparison

Stream columns below describe verified StudyConnect call sites or safe offline tests. Live delivery, latency and operational cost comparisons remain unverified. `StreamChannelView`, `StreamMessageComposer`, `StreamMessageStream`, `StreamChatProvider`, and the server Stream service are the main source references. The legacy channel API privacy regression found in this review is recorded separately.

| Capability | Stream in StudyConnect | Experimental pilot | Decision or next action |
|---|---|---|---|
| Direct messaging | Deterministic channel mapping with JWT and block checks tested offline. Live sends unverified. | DB-backed pairs, authorized inbox and browser exercise. | Keep provider-owned histories distinct. |
| Groups | Stream channel provisioning, legacy tiers and announcements. Offline controller and SDK fixture. | Existing eligible discussion groups, membership and read-only enforcement. | Inventory announcement and stage requirements before cutover. |
| Replies and threads | SDK reply/quote and thread UI inspected. | Quoted replies and one-level threads tested. | Reconcile root IDs and counts in any export rehearsal. |
| Editing and deletion | SDK edit and delete controls inspected. | Revision guard and tombstones tested. | Verify actual provider edit/delete semantics and export format before planning parity. |
| Reactions | SDK calls and counts inspected. | Durable fixed-set reactions tested. | Agree on reaction mapping. |
| Read and typing | Stream SDK and UI events/state inspected. | DM read state, own group position, ephemeral typing tested. | Define group receipt privacy before any expansion. |
| Images and documents | Stream composer upload and render paths inspected. | Private GridFS and narrower format list tested. | Review URL expiration, copy permissions and data classification. |
| Voice | Stream recorder and attachment playback flow inspected. | Browser-produced PCM WAV with synthetic recording coverage. | Verify real devices independently. |
| History and reconnection | Stream SDK-managed history, channel watch and connection handling inspected. | Cursor paging and persisted mutation recovery tested. | Run comparable provider trials on a dedicated test app before claiming parity. |
| Academic moderation | Signed Before Message Send hook for eligible group sends. Local hook tests only. Stream can fail open if the hook is unavailable. [Provider hook contract](https://getstream.io/chat/docs/python/before-message-send-webhook/#performance-considerations) | Transactional group text/caption enforcement including edits, with persistence denied on `BLOCK`. | Keep provider-specific enforcement and documented exclusions clear. |
| Access and admin controls | StudyConnect auth/membership, Stream roles and community moderation controls. Offline checks for access and provisioning. | Current database permission checks and limited scoped deletion. | Preserve provider-side rules and existing Stream-only administration during pilot. |
| Offline behavior | SDK connection/retry paths inspected. Durable offline queue behavior unverified in this app. | In-memory drafts and manual same-key retry, durable committed-state recovery. | Decide whether persistent offline drafts are required. |
| Search | Global and scoped message search UI present. | No message search UI or API. | Define authorized search before broad cutover. |
| Additional workflows | Polls, forwarding, GIFs, announcements and meeting/call integration present in source. | Outside pilot. | Keep Stream/LiveKit ownership for these flows. |
| Performance | No equivalent live benchmark. | Isolated measurements below. | Compare matched workloads and environments before drawing conclusions. |
| Scaling and dependencies | Hosted Stream service and SDK, with StudyConnect adapter, JWT and community state. | Node, Socket.IO, MongoDB replica set and GridFS. Single-instance assessed. | Exercise multi-node authorization and recovery in isolation first. |
| Maintenance and cost | Provider plan, attachment egress, SDK upgrades and operational/support dependency. | Database/storage/backup and egress expenses, scanner operation and engineering/on-call time. | Measure usage and price both systems. No relative cost conclusion. |

## Performance and recovery review

Phase 9 recorded 4.04 sends/sec through its shared DM workload and 6.95 sends/sec across two DMs. Phase 10 ran a separate send profile on the same class of fixture. Windows, Node 22.17.0, eight available logical CPUs, MongoDB 7.0.24 WiredTiger with one replica-set member, 24 synthetic sends in each row, and localhost transport. Several offline test processes ran concurrently. The database monitor counted durations and outcomes for each command without storing arguments, IDs or content. The fixture emits Node CPU and end RSS as well. [Phase 9 measurements](EXPERIMENTAL_CHAT_RELIABILITY.md#measured-baseline)

| Sample | Parallel sends | Successful/failed | Sends/sec | Mean ms | p50 ms | p95 ms | Transaction starts / successful commits | `findAndModify` failures |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Direct service, serial | 1 | 24/0 | 9.51 | 105.07 | 95.84 | 126.97 | 24 / 24 | 0 |
| Direct service, one DM | 4 | 24/0 | 5.83 | 653.17 | 563.26 | 1642.09 | 94 / 24 | 70 |
| Direct service, two DMs | 4 | 24/0 | 9.95 | 389.90 | 332.99 | 642.81 | 40 / 24 | 16 |
| REST, serial | 1 | 24/0 | 8.71 | 114.75 | 109.71 | 145.17 | 24 / 24 | 0 |
| Socket acknowledgement, serial | 1 | 24/0 | 7.11 | 140.58 | 141.32 | 170.57 | 24 / 24 | 0 |

p99 is omitted at 24 observations. The direct service comparison controls for transport and shows contention from allocating sequence and mutating the same conversation row. Splitting traffic reduced extra transaction starts from 70 to 16 in the final run and from 72 to 20 in an earlier run. Even the serial service issued 72 conversation reads, 144 user reads and 72 block reads for 24 messages because authorization is checked before, during and near commit. Commit command mean was 12.04 ms in the final serial service sample. The shared-row sample had one topology probe and the split workload had none. Socket acknowledgement still waits for persistence, while content-free hints and per-socket authorization can run in the background and added user and conversation queries to the socket interval.

Serial REST completed faster than service-only in the earlier run and slower in the final run. The batches ran in a fixed order and include different setup, warm-up, network and scheduling work. They cannot isolate wire, message serialization or rendering time by subtraction. Database durations are client-observed, some commands overlap, and the timing does not describe a production node or hosted Stream. No performance-driven write-path changes were made. For future load testing, repeat randomized/warmed batches on dedicated hardware, measure command retries and connection-pool wait under realistic room fanout, and protect the final authorization boundary. If a hot group saturates, test per-conversation admission and sustained throughput before considering a different sequencing design. Recovery after MongoDB restart and lost hints uses durable changes, while multi-node failover, backup restoration and long-duration browser load remain unverified.

## Resource authorization and migration decision

The project owner approved **Option A** after Phase 10. The platform-wide Academic Vault remains open to eligible authenticated contributors. A community record receives this exemption only through the server's explicit binding to the verified seeded Vault. Ordinary named public, private, and invite-only communities require current membership to contribute. Multipart initiation and completion enforce the same policy, and completion rechecks access after storage finalization. The original 403 assertion remains intact. Existing resource records were preserved and historical visibility and storage URLs warrant a separate audit. [Resource service](../backend/src/services/resource.service.ts) and [resource guide](resource-sharing.md)

### Post-Phase 10 verification commands

The resource and offline messaging regressions ran from `backend` against disposable MongoDB fixtures with local storage, no backend dotenv file and live B2 disabled. Existing Stream tests used their offline fixtures.

```powershell
$env:DOTENV_CONFIG_PATH = Join-Path (Get-Location) '.test-tmp/no-dotenv'
$env:STORAGE_MODE = 'LOCAL'
$env:B2_ENABLED = 'false'
$env:TEMP = (Resolve-Path '.test-tmp').Path
$env:TMP = $env:TEMP
$env:UPLOAD_DIR = Join-Path $env:TEMP 'vault-auth-fixture-uploads'
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/resource.integration.test.ts tests/upload-initiate-route.test.ts tests/storage.test.ts tests/validators.test.ts tests/auth.integration.test.ts tests/security-middlewares.test.ts tests/communities.integration.test.ts tests/academic-moderation.integration.test.ts tests/stream.test.ts tests/stream-channels.test.ts tests/stream-academic-moderation.test.ts tests/stream-webhook-only-proxy.test.ts tests/experimental-chat.test.ts tests/experimental-community.integration.test.ts tests/experimental-group-messaging.integration.test.ts tests/experimental-direct.integration.test.ts
node ../node_modules/eslint/bin/eslint.js src/app.ts src/config/env.ts src/constants/resource.ts src/controllers/resource.controller.ts src/middlewares/resource-file.middleware.ts src/models/resource.model.ts src/models/upload-session.model.ts src/repositories/resource.repository.ts src/services/resource.service.ts src/services/storage.service.ts src/utils/resource-file-access.ts tests/resource.integration.test.ts tests/storage.test.ts tests/upload-initiate-route.test.ts
```

From `web`.

```powershell
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 src/test/document-preview.test.tsx src/test/resource-card-department.test.tsx src/test/resource-delete.test.tsx src/test/upload-engine.test.ts
node ../node_modules/eslint/bin/eslint.js src/api/resources.api.ts src/components/download-button.tsx src/hooks/use-resource.ts src/pages/community-resources.page.tsx src/pages/connections-resources.page.tsx src/components/resources/DocumentContentRenderer.tsx
```

From the repository root.

```powershell
npm run build -w backend
$env:GOMAXPROCS = '2'
$env:GOMEMLIMIT = '512MiB'
npm run build -w web
git -c core.fsmonitor=false diff --check
```

The post-Phase 10 resource authorization correction is verified locally. The final backend run passed 16 files with **198 passed, 0 failed and 1 skipped**. This includes 21 resource integration cases, four upload-initiation route cases, 25 storage passes, and the offline Stream, experimental chat, community, authentication and moderation regressions. The original non-member assertion returned HTTP 403 and verified that no resource was created. A live B2 storage check was skipped. An earlier broad attempt hit MongoDB fixture startup and teardown timeouts, which cleared in the final run. The final frontend run passed **22 tests in four files**. The backend and web builds, targeted backend lint and Git diff check passed. Targeted web lint reported 27 errors and four warnings, with matching counts per file on the baseline for `DocumentContentRenderer.tsx` and `connections-resources.page.tsx`. The web build also emitted the existing Vite chunk-size warning. No live storage or messaging provider verification was performed for this correction.

| Files changed for this correction | Responsibility |
|---|---|
| [Backend environment example](../backend/.env.example), [environment schema](../backend/src/config/env.ts), [resource constants](../backend/src/constants/resource.ts) | Optional explicit binding to the existing Vault. |
| [Resource service](../backend/src/services/resource.service.ts), [resource repository](../backend/src/repositories/resource.repository.ts), [resource model](../backend/src/models/resource.model.ts) | Destination and membership checks, discovery, visibility, and local URL lookup. |
| [Storage service](../backend/src/services/storage.service.ts), [upload session model](../backend/src/models/upload-session.model.ts) | Single finalizer and complete local file assembly before publication. |
| [HTTP app](../backend/src/app.ts), [resource controller](../backend/src/controllers/resource.controller.ts), new [file middleware](../backend/src/middlewares/resource-file.middleware.ts) and [file link utility](../backend/src/utils/resource-file-access.ts) | Short-lived signed local links, access rechecks, no-store responses, and query token redaction. |
| [API client](../web/src/api/resources.api.ts), [download button](../web/src/components/download-button.tsx), [resource hooks](../web/src/hooks/use-resource.ts), [document renderer](../web/src/components/resources/DocumentContentRenderer.tsx), [community resources page](../web/src/pages/community-resources.page.tsx), [connections resources page](../web/src/pages/connections-resources.page.tsx) | Preview and download through authorized resource endpoints. |
| [Resource integration tests](../backend/tests/resource.integration.test.ts), [upload route tests](../backend/tests/upload-initiate-route.test.ts), [storage tests](../backend/tests/storage.test.ts) | Regression coverage and updated authorization fixtures. |
| [Resource sharing guide](resource-sharing.md), [final readiness review](EXPERIMENTAL_CHAT_FINAL_REVIEW.md) | Approved policy, behavior, verification and remaining audit scope. |

1. Keep Stream primary and continue the experiment in parallel. If approved later, start with dedicated synthetic conversations and per-conversation provider ownership enforced by the server. One provider accepts writes for a conversation at a time. Feature flags gate cohort, read routes, sending, and rollback independently.
2. Rehearse export in a dedicated Stream test app before importing anything. Stream documents asynchronous authenticated channel/user export. Validate actual payloads, scoped access, retention, attachment URL availability, identity mapping through the existing mapped user IDs, and how membership, tombstones, replies, read positions and reactions are represented. Store manifests, counts and checksums with restricted access. No real export was performed. [Stream export API](https://getstream.io/chat/docs/node/exporting-channels/)
3. Build idempotent import and reconciliation in an approved future phase. Preserve the source provider and external IDs, timestamps, sender mapping, privacy boundaries, tombstones and order. Copy approved attachments to private storage with integrity and scan checks. Identify unexportable/deleted data and records affected by retention. Validate per-conversation counts and representative samples without exposing message bodies in logs.
4. For authorized cutover, freeze conversation writes briefly or use an approved single-writer handoff with a recorded high-water mark. Verify authority, access, latest sequence, historical reads and attachment permissions before switching. Keep Stream histories readable according to policy and exclude LiveKit/meeting channels. Define alert thresholds for commit failures, recovery lag, permission denials and scan backlog. Avoid dual writes unless a separate consistency design is approved.
5. Rollback means stopping experimental writes and reconciling experimental-only committed data before restoring Stream write ownership. A flag can switch routing, but it cannot transfer data. If new history cannot be safely imported back, preserve it in an authorized read-only transcript and record the handoff. Rehearse this with test data before any customer-facing rollout.

## Verification commands and results

Build the browser fixture from the repository root. It uses the normal application entry point and an empty Vite environment directory. Its browser API and Socket.IO targets resolve to its own loopback origin. The fixture mounts actual auth, profile, community and experimental handlers, denies unrelated API endpoints, and does not mount a Stream or LiveKit endpoint. Chromium uses isolated profiles and contexts. The process uses a fixture-owned localhost CSP, a closed proxy for non-loopback context traffic, and a disposable WiredTiger replica set. Browser scenarios use app login, chat controls and existing policy APIs. The test stimulates disconnects, duplicate hints and membership status changes on the fixture only.

```powershell
$env:GOMAXPROCS = '2'
$env:GOMEMLIMIT = '512MiB'
node web/scripts/build-experimental-e2e.mjs
```

Run backend checks from `backend`, using the project's installed dependencies and a compatible trusted MongoDB binary in MongoMemoryServer's cache. The temp directory is for test-only data.

```powershell
New-Item -ItemType Directory -Force '.test-tmp' | Out-Null
$env:DOTENV_CONFIG_PATH = Join-Path (Get-Location) '.test-tmp/no-dotenv'
$env:STORAGE_MODE = 'LOCAL'
$env:B2_ENABLED = 'false'
$env:TEMP = (Resolve-Path '.test-tmp').Path
$env:TMP = $env:TEMP
$env:UPLOAD_DIR = Join-Path $env:TEMP 'phase10-fixture-uploads'

$env:EXPERIMENTAL_CHAT_BROWSER = 'true'
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat.browser.test.ts
$env:EXPERIMENTAL_BROWSER_BINARY = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 --testNamePattern='records, persists' tests/experimental-chat.browser.test.ts
Remove-Item Env:EXPERIMENTAL_CHAT_BROWSER, Env:EXPERIMENTAL_BROWSER_BINARY

$env:EXPERIMENTAL_CHAT_PROFILE = 'true'
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 --testNamePattern='profiles matching' tests/experimental-direct.integration.test.ts
Remove-Item Env:EXPERIMENTAL_CHAT_PROFILE

$env:EXPERIMENTAL_CHAT_RESTART_MONGOD = 'true'
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 --testNamePattern='recovers a committed send' tests/experimental-direct.integration.test.ts
Remove-Item Env:EXPERIMENTAL_CHAT_RESTART_MONGOD

node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat-diagnostics.test.ts tests/experimental-attachment-files.test.ts tests/experimental-direct.integration.test.ts tests/experimental-group-messaging.integration.test.ts tests/experimental-community.integration.test.ts tests/experimental-chat.test.ts tests/auth.integration.test.ts tests/communities.integration.test.ts tests/security-middlewares.test.ts tests/socket-notification.test.ts tests/academic-classifier.test.ts tests/academic-moderation.model.test.ts tests/academic-moderation.integration.test.ts tests/stream-academic-moderation.test.ts tests/stream-academic-moderation.route.test.ts tests/stream-channels.test.ts tests/stream.test.ts tests/stream-webhook-only-proxy.test.ts tests/storage.test.ts tests/upload-initiate-route.test.ts tests/resource.integration.test.ts

node ../node_modules/eslint/bin/eslint.js src/services/stream.service.ts tests/stream.test.ts tests/stream-channels.test.ts tests/helpers/offline-stream.ts tests/experimental-chat.browser.test.ts tests/helpers/experimental-browser.ts tests/experimental-direct.integration.test.ts
```

From `web`.

```powershell
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 src/test/experimental-direct.test.tsx src/test/experimental-chat.test.tsx src/test/experimental-voice.test.tsx src/test/stream-message-composer-moderation.test.tsx src/test/academic-moderation-section.test.tsx src/test/token-service.test.ts src/test/upload-engine.test.ts
node ../node_modules/eslint/bin/eslint.js scripts/build-experimental-e2e.mjs
```

From the repository root.

```powershell
npm run build -w backend
npm run build -w web
git -c core.fsmonitor=false -c core.safecrlf=false diff --check
```

| Browser journey | Observed in Phase 10 |
|---|---|
| Chrome two-student DM | Passed. Real login and two separate contexts, DM creation and delivery, quoted reply, read receipt, cross-session reaction, edit while the recipient was disconnected, recovery under 100 ms emulated latency, duplicate/reordered content-free hints, tombstones on both sessions, and preserved deletion after refresh. The final transcript contained two persisted messages. |
| Chrome two-student group | Passed. Both students opened the same group, exchanged text and threaded replies, and saw the reply count. An owner enabled the persisted policy through the authenticated settings API. Academic text and the ambiguous `Why?` saved. A clearly off-topic message left the draft intact and no stored record. A muted member lost the composer, and removal cleared the transcript and denied fresh history. Switching accounts in the original browser context showed no prior group data. |
| Chrome voice note | Passed. Recorded fake audio, saved a WAV-backed attachment, fetched through the authorized API and played it in the peer context. |
| Edge selected voice note | Passed on rerun. The two other browser scenarios were filtered out on Edge. |

The original Phase 10 backend regression ran 21 files with **224 passed, 1 failed and 1 skipped**. At that point the Resource Upload case expected 403 for a non-member and returned 201. The skipped storage check requires live B2. The offline Stream token and channel suites passed all 18 tests. An initial run had five additional failures in those suites because they expected configured provider credentials. Those tests now verify the same API behavior through the offline adapter.

The isolated process restart passed the selected durable recovery test, with 23 unrelated tests filtered out. The monitored performance test passed its five 24-send samples, with one selected test and 24 unrelated cases filtered out. The frontend regression passed all 58 tests. The fixture and app builds completed, with Vite's existing large-bundle warning. Backend production compilation and targeted lint passed. Browser checks used synthetic identities, local-only permissions, and no live-provider sessions.

The separate test-inclusive check `node ../node_modules/typescript/bin/tsc --project tsconfig.json --noEmit` from `backend` reported the 21 existing academic moderation and Vault diagnostics tracked in Phase 9, with zero in the Phase 10 files. The production backend TypeScript build passed independently.

## Phase 10 files and priorities

| Change | File |
|---|---|
| Restricted Stream discovery guard | [stream.service.ts](../backend/src/services/stream.service.ts) |
| Offline Stream SDK behavior and regression checks | [offline-stream.ts](../backend/tests/helpers/offline-stream.ts), [stream.test.ts](../backend/tests/stream.test.ts), [stream-channels.test.ts](../backend/tests/stream-channels.test.ts) |
| Two-context browser suite, Chromium automation and fixture build | [experimental-chat.browser.test.ts](../backend/tests/experimental-chat.browser.test.ts), [experimental-browser.ts](../backend/tests/helpers/experimental-browser.ts), [build-experimental-e2e.mjs](../web/scripts/build-experimental-e2e.mjs) |
| Transaction and authorization measurement | [experimental-direct.integration.test.ts](../backend/tests/experimental-direct.integration.test.ts) |

Prove a real scanner with required-scan enforcement and finish real-device voice tests before broadening attachment access. Then run longer load and restore rehearsals against isolated services and verify feature parity with a dedicated Stream test app. Any migration or production change requires a separate approval and a tested rollback with explicit history ownership.

## Final isolated reliability and migration failure checks — November 22, 2026

The synthetic migration harness passed two cases, including committed-batch resume/replay, duplicate/conflicting IDs, explicit missing/unsupported data reconciliation, synthetic partial GridFS cleanup, and rollback-reconciliation failure. On incomplete rollback, the test-only ownership record disables writes and retains the destination transcript read-only. It does not alter application routing.

The two-instance suite passed 1/1 after adding an induced relay stop on instance B. A commit from A was not immediately hinted to B during the stop; B recovered the mutation and canonical message via its durable cursor. After relay restart, a later commit generated a hint. This was a relay process interruption, not a MongoDB change-stream error or oplog-token-expiry test. Existing cleanup lease/retry/concurrent-sweep coverage also passed within the focused regression suite.

| Remaining blocker | Status | Next evidence required |
|---|---|---|
| Actual MongoDB change-stream outage / invalid resume token | NOT VERIFIED | Controlled disposable replica-set interruption and token expiry test with bounded rollback and no production DB. |
| Sustained mixed DM/group/edit/reaction load | NOT VERIFIED | Dedicated duration-bounded synthetic profile with p50/p95/p99 where justified, transaction retries, resource limits, and isolated DB. |
| Live Stream export and schema | NOT VERIFIED | Separately authorized dedicated test app export and payload review. |
| Migration-ready importer and complete rollback | BLOCKED | Durable production-disabled importer, explicit unsupported-data policy, source freeze/high-water evidence, reverse reconciliation, and operational ownership. |
| Device/operational readiness | BLOCKED/PARTIAL | Physical mobile/microphone verification, assigned scanner/backup/cleanup owners, approved signature freshness and RPO/RTO policies. |

The focused suite (migration, two-instance, direct/group, attachment/audit, and shared rate limits) passed **7 files / 51 tests**; after adding partial GridFS-delete interruption coverage, the latest direct suite passed **29/29**. A separate opt-in sustained workload passed **1/1**: five conversations, 59 operations, zero failures over 67.0 seconds, 0.88 ops/sec, average latency 463.47 ms, p50 482.17 ms, p95 630.14 ms; p99 omitted (<100 samples). Node CPU time was 9,140 ms and RSS was 112.45 MiB at start / 110.12 MiB at end on Windows x64, Node 22.17.0, 8 logical CPUs, with a one-member disposable WiredTiger replica set. Transaction retry count was unavailable. This is a low-rate correctness sample, not a capacity result. Backend and frontend production builds, targeted ESLint, and Git whitespace checks passed. Local verification remains distinct from live-provider and production readiness; Stream remains primary and no production cutover is approved.
