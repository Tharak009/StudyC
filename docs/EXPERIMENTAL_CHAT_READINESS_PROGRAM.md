# Experimental chat reliability, security, and migration readiness

**Evidence date:** November 18, 2026
**Scope:** Local synthetic verification and planning only. No production deployment, remote/pilot database access, provider cutover, or real conversation migration was performed.

## Executive result

The reliability program adds a bounded DM/group load run and a Chromium narrow-viewport regression check. Existing experimental authorization, attachment, scanner, resource, and browser checks were rerun using disposable local data. Stream Chat remains the primary provider; the custom implementation remains a single-instance experimental pilot.

## Synthetic Stream-style migration rehearsal

The follow-up [synthetic migration rehearsal](EXPERIMENTAL_CHAT_MIGRATION_REHEARSAL.md) passed one isolated MongoDB replica-set integration test covering deterministic mapping, duplicate suppression, DM/group history, tombstones, replies/threads, edit metadata, reactions, read state, a private GridFS checksum, current access checks, and a test-only single-writer cutover/reconciliation/rollback. The source was a documented-contract approximation, not a captured Stream export. No provider credentials, live export, remote database, or normal routing were used. Real export schema, durable importer implementation, unsupported-field policy, and operational cutover/rollback remain blocked pending separate authorization and design review.

| Workstream | Status | Evidence and outstanding boundary |
|---|---|---|
| 1. Load, recovery, and multi-instance | **PARTIALLY VERIFIED — multi-instance deployment BLOCKED** | The follow-up verified MongoDB change-stream hints for DM/group commits, current recipient authorization, shared atomic message and upload limits, durable cursor recovery, restart handling, and concurrent cleanup on a disposable replica set. Typing, connection/transfer caps, cleanup ownership operations, and production-scale behavior remain process-local or unverified. Native `mongorestore` index construction passed bounded async local fixture runs; synchronous test-runner timeouts remain a harness diagnostic. |
| 2. Browser/device compatibility | **PARTIALLY VERIFIED** | Chrome 157 and Edge 157 each passed 6 full browser scenarios plus the new narrow portrait/landscape check. Real Android/iOS/Safari, touch hardware, native file picker, physical microphone, and real 60-second recording remain unverified. |
| 3. ClamAV operations | **PARTIALLY VERIFIED** | Real clean and custom-signature detection paths were previously verified. Current daemon is stopped; no signature freshness threshold, alerting, automatic update, persistent service, or assigned operator exists. Mandatory scanning stays disabled. |
| 4. Historical attachment audit | **PARTIALLY VERIFIED** | The count-only aggregation passed its synthetic fixture test. It was not run against an actual pilot database; historical counts and clean-only impact remain UNKNOWN. |
| 5. Stream parity | **PARTIALLY VERIFIED** | Source inspection, offline Stream mocks, and experimental tests establish local capability differences. No comparable live Stream trial or cost/performance comparison was performed. |
| 6. Migration and rollback | **PLAN PREPARED; REHEARSAL NOT VERIFIED** | A synthetic-only single-writer, export/import, validation, and rollback design is documented below. No export API, import adapter, dual write, or migration fixture was executed. |

## Phase 1 — Load, recovery, and instance boundaries

### Bounded local measurements

Command, from `backend`:

```powershell
$env:DOTENV_CONFIG_PATH = Join-Path (Get-Location) '.test-tmp/no-dotenv'
$env:STORAGE_MODE = 'LOCAL'
$env:B2_ENABLED = 'false'
$env:TEMP = (Resolve-Path '.test-tmp').Path
$env:TMP = $env:TEMP
$env:UPLOAD_DIR = Join-Path $env:TEMP 'phase9-fixture-uploads'
$env:EXPERIMENTAL_CHAT_BENCHMARK = 'true'
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 --testNamePattern='measures' tests/experimental-direct.integration.test.ts tests/experimental-group-messaging.integration.test.ts
```

Two selected benchmark tests passed; 39 unrelated test cases were filtered. Workloads used synthetic users and disposable one-member MongoDB 7.0.24 WiredTiger replica sets on Windows, Node 22.17.0, eight logical CPUs, and loopback services. No configured dotenv file, remote database, Stream, or LiveKit was used. There were zero failed operations in the reported benchmark rows. p99 is not reported for these small send samples.

| Workload | Users / operations | Success/failure | Throughput | Mean / p50 / p95 latency |
|---|---:|---:|---:|---:|
| Shared DM conversation sends | 2 / 32 | 32 / 0 | 12.24 sends/s | 317.50 / 235.25 / 907.02 ms |
| Independent DM sends | 4 / 24 | 24 / 0 | 15.40 sends/s | 253.53 / 244.17 / 321.93 ms |
| Shared group sends | 3 / 24 | 24 / 0 | 4.57 sends/s | 643.00 / 523.35 / 1,125.24 ms |
| Independent group sends | 4 / 24 | 24 / 0 | 9.57 sends/s | 411.39 / 430.12 / 506.22 ms |
| DM idempotent retry | 2 / 24 | 24 / 0 | 57.85 ops/s | 68.31 / 66.22 / 80.90 ms |
| DM reconnect recovery | 2 / 24 | 24 / 0 | 52.48 ops/s | 75.66 / 70.52 / 107.02 ms |
| Group mutation recovery | 3 / 24 | 24 / 0 | 41.13 ops/s | 96.64 / 100.13 / 105.98 ms |

These are local harness results, not capacity targets or production throughput. The four send workloads show contention in shared conversation sequence updates and improved throughput when traffic is spread across conversations. They do not isolate every authorization query, transaction retry, or socket scheduling cost. The selected output did not include transaction conflict counts, so this run makes no new conflict-count claim. RSS is a process sample, not a peak.

The sampled inbox, timeline, thread, change-feed, reaction, read-state, attachment ownership/cleanup, group, and membership plans used index scans and bounded fetches. Representative history and change pages each examined 26 documents/keys for 26 returned rows; the sampled point lookups examined one. This is a small-fixture query-plan check; no index changes were justified.

### Two-instance verification — November 18, 2026

`backend/tests/experimental-chat-two-instance.integration.test.ts` started two independent Node processes on separate loopback ports, sharing one disposable MongoDB 8.0.4 replica set. Each process initialized its own experimental REST API and `/experimental-chat` namespace. The fixture used synthetic users, one restricted group and no dotenv, remote database, Stream, or LiveKit access.

Results: DM and group messages committed through A were readable through B; reverse-direction writes worked; eight concurrent same-conversation messages across instances had unique sequences; a simultaneous cross-instance retry returned one message ID; replies/threads, edits, reactions, and deletion tombstones were visible from the other process and durable changes were recoverable. Group-muted reads worked while sends were denied; after membership changed to LEFT, B emitted `conversation:accessRevoked` and denied later protected reads/writes. DM blocking and suspended-account reads were denied. A private GridFS attachment uploaded/claimed through A downloaded through B for the peer and returned 403 to an unrelated account. Two cleanup calls concurrently retired an expired staged attachment without removing the committed attachment's GridFS bytes. Stopping A disconnected its socket; restarting A and reconnecting succeeded, while B continued serving data and recovered a subsequent committed mutation.

At the first test, a socket subscribed on B did **not** receive `conversation:changed` for a commit on A within the 500 ms observation window. The follow-up added a MongoDB change-stream relay on each instance and verified DM and group hints to authorized subscriptions; a one-run DM hint was observed at 242 ms. The receiving instance independently rechecks each recipient's session and current conversation permissions, and the test confirmed an unrelated user could neither subscribe nor observe the group hint. This is evidence of local cross-process propagation, not a latency guarantee.

The earlier process-local limiter was replaced for experimental chat write, read, upload, and download request budgets with atomic MongoDB counters and an expiry index. The two-instance fixture combined 62 message attempts across A/B and returned two 429s; 18 upload attempts combined across A/B likewise returned two 429s. A separate three-test fixture verified concurrency, account isolation, expiry/reset, and fail-closed behavior. Socket maps, typing state, connection/session counters, upload/download concurrency caps, and local diagnostic gauges remain process-local. Attachment cleanup's MongoDB lease prevented concurrent sweeps from double-retiring the fixture, but two fully scheduled server loops, crash fencing, and operational worker ownership were not rehearsed. Account suspension, block and membership operations rechecked shared database state; allowlist changes during a rolling process restart and precise DM socket-revocation timing remain untested.

The first follow-up run measured initial message request 187 ms; cross-instance DM hint 242 ms; eight concurrent sends 1,030 ms total; commit to read through the other process 166 ms; membership revocation observation 124 ms; instance restart and socket reconnect 7,319 ms. Two November 19 repeats observed DM hints at 79 ms and 78 ms. The latest measured 59 ms initial send, 558 ms eight-send batch, 84 ms cross-process history read, 164 ms membership revocation observation, and 2,193 ms instance restart/reconnect. A 31-REST/30-Socket.IO cross-instance sequence for one account committed 29 messages and rejected one write at the shared 60/minute limit. Across both instances, 2/62 message probes and 2/18 upload probes were also rejected. No p50/p95/p99 or process CPU/memory profile is claimed. These local observations are not campus capacity or failover guarantees. The focused follow-up suite passed 43/43 across two-instance, shared-rate, DM, and group tests; the latest mixed-transport expansion was rerun as 1/1 two-instance test. Full architecture and boundaries are in [the reliability guide](EXPERIMENTAL_CHAT_RELIABILITY.md#two-instance-experimental-chat-verification-november-18-2026).

No Socket.IO adapter, broker, Redis, leader-election service, or external infrastructure was introduced. The experimental application now has a MongoDB change-stream hint relay and MongoDB-backed shared request budgets. Multi-instance deployment remains blocked pending cross-instance typing, connection/transfer-cap policy, designated cleanup ownership, sticky-session/load-balancer testing if polling is enabled, outage and long-duration verification, and production load/resource budgets. This local test does not verify load balancing or production failover.

### Native MongoDB index restore investigation

The prior stall was reproduced by the test's synchronous `spawnSync` diagnostic twice at 30,028 ms and 30,030 ms, during index restoration. The same fixture/tool/server configuration completed native restore three times with asynchronous process handling (2,270 ms, 2,945 ms, 2,689 ms). The latest run exited 0, restored 36 documents and created the GridFS chunks unique index. MongoDB logs recorded normal index-build completion. `$currentOp` polling and resource samples ran in the async mode; the short `$currentOp` snapshots did not catch a live index operation. They were unavailable during `spawnSync` because it blocks the Node event loop. The evidence points to a synchronous harness/process interaction but does not prove the low-level timeout cause. The native chunks-index stall was not reproduced in the corrected async rehearsal.

The fallback remains independently verified: `mongorestore --noIndexRestore`, followed by recreation from dump `.metadata.json`, restored 13 collections and compared 34 index specs. Keep both strategies documented; use normal asynchronous native restore by default for this disposable fixture, with the metadata rebuild fallback available if an operational restore encounters a native index issue. Do not perform destructive index diagnosis against a real database.

## Phase 2 — Browser and device compatibility

| Environment | Result | What this verifies |
|---|---|---|
| Chrome 157.0.8103.79, Windows 10 Home Single Language 26H2 | **7/7 passed** | Six existing two-user DM, group authorization/moderation, voice, attachment, retry, recovery, logout/account-switch scenarios plus one narrow viewport test. |
| Edge 157.0.4341.60, same Windows build | **7/7 passed** | Same seven scenarios in installed Edge. |
| Chromium viewport emulation | **1/1 per browser passed** | Direct workspace at 390×844 and 844×390: no document horizontal overflow; composer and Send control remained inside the viewport. |
| Firefox, Desktop Safari, Android Chrome, iOS Safari | **NOT VERIFIED** | Not installed/available or no physical/suitable environment. |
| Physical microphone and native OS file picker | **NOT VERIFIED** | Existing E2E uses synthetic microphone input and CDP file-input assignment. |
| Touch, mobile keyboard, real background interruption, true 60-second elapsed recording | **NOT VERIFIED** | Narrow desktop viewport checks do not emulate these hardware/browser behaviors. |

The viewport check is a new test-only change in `backend/tests/helpers/experimental-browser.ts` and `backend/tests/experimental-chat.browser.test.ts`. It did not reveal a reproducible layout defect, so no application UI was changed. Manual device steps and a results template are in [the final review's device checklist](EXPERIMENTAL_CHAT_FINAL_REVIEW.md#browser-and-device-compatibility--november-18-2026).

## Phase 3 — ClamAV operating readiness

The verified local ClamAV 1.5.4 installation and prior real-daemon tests remain the evidence for clean-file scanning, harmless custom-signature detection, infected-file rejection, and outage denial. This program did not repeat those scans. A read-only local check found no running ClamAV process and no listener on port 3310 at check time. The portable daemon has no service, scheduled FreshClam task, or automatic startup. PING/VERSION are health checks, not signature-freshness proof; current diagnostics do not enforce a maximum signature age.

Mandatory scanning remains disabled in the normal runtime. Scanner operational readiness is **BLOCKED** pending an operator and approved signature-age limit, plus a monitored update/restart/outage procedure. Ownership remains **UNASSIGNED**. See [ClamAV operations and verification](EXPERIMENTAL_CHAT_CLAMAV.md). No EICAR test was repeated.

## Phase 4 — Historical attachment audit

`backend/tests/experimental-attachment-audit.test.ts` passed **1/1 synthetic test** on a disposable replica set. It exercises aggregate-only counts for scan verdicts, missing verdicts, cleanup state, committed links, deleted-message links, and the clean-only access impact. The pipeline returns aggregates and the test does not emit identifiers or contents.

No real pilot database was identified or authorized. The actual audit was not run: historical attachment counts and clean-only impact are **UNKNOWN**. No files were read, rescanned, backfilled, or modified. The approved policy remains: retain historical metadata/bytes and committed messages, never auto-mark old files CLEAN, and require CLEAN for claims/downloads in a future separately approved mandatory mode. Non-clean history would remain stored but protected attachment routes would deny it under that mode.

## Phase 5 — Stream Chat feature parity and dependency review

This matrix distinguishes code inspection/offline tests from live provider verification. No Stream credentials or live app were used in this program.

| Capability | Stream in StudyConnect | Experimental pilot evidence | Gap before replacement / priority |
|---|---|---|---|
| Direct messages | SDK-backed identity/channel mapping and block checks; offline SDK/API tests. Live delivery not tested here. | Mongo-backed pair conversations, two-user E2E, history and recovery. | **P0:** live comparative tests, identity/export mapping, and equivalent admin/support rules. |
| Communities, discussion groups, announcements | Stream channel provisioning, group tiers and announcement flows exist. Offline provisioning tests; no live channel exercise here. | Existing communities/groups with membership checks; discussion groups tested. Announcements excluded. | **P0:** define announcement ownership and migrate only after channel/group mapping and policy parity. |
| Replies and threads | Stream reply/thread UI and SDK paths inspected. | Quoted replies and flat one-level threads tested. | **P1:** validate provider export shape and mapping of thread roots/counts. |
| Editing and deletion | UI/SDK controls inspected; live semantics unverified. | Revision conflicts, edits, author/scoped moderator deletion, tombstones, refresh/recovery tested. | **P1:** reconcile histories, moderation, deletion retention, and provider audit behavior. |
| Reactions | SDK UI and calls inspected; no live test. | Fixed-set durable reactions tested cross-session and through recovery. | **P2:** emoji normalization and export/import mapping. |
| Read receipts and typing | Stream SDK/UI state inspected; provider semantics not tested live. | DM read position, privacy-limited group position, ephemeral typing tested. | **P2:** define group privacy and cross-device semantics. |
| Search | Existing Stream UI exposes global/scoped search. | No experimental message search endpoint/UI. | **P0** if search is a required StudyConnect workflow; design authorization and deletion indexing. |
| Images and documents | Stream composer upload/render paths inspected. | Private GridFS; PNG/JPEG/WebP and PDF/UTF-8 TXT allowlist and authenticated downloads; E2E covers PNG/PDF/TXT. | **P1:** parity of formats, retention, URL expiry, quotas and import integrity; scan must be operational. |
| Voice messages | Stream recorder/playback UI inspected; live test not run. | PCM WAV voice notes; synthetic microphone, upload, playback and recovery tested. | **P1:** physical/mobile compatibility remains unverified. |
| Polls | Existing Stream poll creation/viewing components and API paths present. | Not implemented in experimental chat. | **P1** if active community workflow; otherwise explicitly exclude and preserve Stream history. |
| Forwarding | Existing Stream forward UI/API path present. | Not implemented. | **P2:** define original attribution, destination permissions and attachment copying. |
| GIFs | Existing Stream composer supports its provider-specific media flow. | Not implemented; experimental allowlist rejects unsupported active formats. | **P2:** product decision and safe provider/source policy. |
| Academic moderation | StudyConnect Before Message Send hook is local-tested but depends on Stream configuration; provider can fail open on hook outage. It does not cover binary content or verified edit interception. | Persisted community policy, group text/caption/reply/edit enforcement, `BLOCK` before commit. Binary content not classified. | **P0:** establish operational fail-closed coverage and feature-specific policy parity; do not assume equivalent provider behavior. |
| Membership, moderation, admin | Stream roles/channel membership and StudyConnect community rules; offline coverage. | Current membership rechecked on protected operations; scoped group moderation; no global-role bypass. | **P0:** map admins/moderators and revocation timing without widening scope. |
| Notifications | Existing Stream and app notification flows present; live provider delivery not tested here. | Socket hints and recovery within one process; notification parity is not established. | **P1:** inventory push/email/in-app semantics, preferences, and missed notifications. |
| History/offline/reconnection | SDK history, watch/reconnect paths inspected; durable offline queue not verified in this app. | Bounded history, persisted mutation recovery, retry/idempotency; drafts are in-memory and not auto-resubmitted after refresh. | **P0:** export completeness, offline draft product decision, recovery operation and retention. |
| Meeting/call integration | Stream meeting chat and LiveKit call integration exist. | Explicitly out of scope; experimental DM/group does not own meeting chat or calls. | **P0:** keep Stream/LiveKit meeting ownership unless separately redesigned and approved. |
| Performance and scaling | No matched live benchmark. | Local synthetic measurements only; one process. | **P0:** comparable test-app study and two-instance authorization/recovery test. |
| Dependencies and operations | Hosted Stream service/SDK and provider plan/support dependency. | MongoDB replica set, GridFS, Node/Socket.IO, private storage, scanner and backup/on-call obligations. | **P0:** operational ownership, RPO/RTO, scan freshness, cost/retention and recovery controls. |

Priorities: P0 blockers for any replacement/cutover; P1 important workflow or security parity; P2 optional or product-decision dependent. No relative performance, reliability, or cost claim is supported by these unmatched environments.

## Phase 6 — Synthetic-only migration and rollback design

No migration or import code was run. This is the design baseline for a separately authorized future rehearsal, not a cutover plan approved for production.

1. **Provider ownership and single writer.** Assign an immutable provider owner per conversation (`STREAM` or `EXPERIMENTAL`) in an authoritative routing layer. A server-side compare-and-set lease/version guards ownership changes. Every send route checks the owner. Never dual-write. Keep read routing separate from write ownership, and make cohort, read, send, and rollback flags independently controllable.
2. **Export manifest.** For a dedicated Stream test app, produce a restricted manifest with export run/version, provider conversation/channel IDs, mapped StudyConnect user IDs, membership/role/status snapshots, message/reaction/thread/edit/tombstone counts, attachment counts/bytes/digests, time range/high-water markers, and per-conversation checksums. Do not place message text, credentials, or signed URLs in general logs.
3. **Identity and policy mapping.** Reconcile Stream user IDs to existing StudyConnect users through verified mappings; do not infer from display name/email alone. Map community/group association and membership through authoritative records. Unknown participants, channel types, announcement channels, and unsupported provider metadata go to a restricted exception report, not a guessed mapping.
4. **Message and mutation mapping.** Preserve source provider IDs, sender, timestamps, order, replies/thread root, reactions, edits, deletion/tombstone state, read state only where export semantics support it, and source change markers. Define how gaps, moderation metadata, unsupported system events, and deleted/retained content are represented before an importer is built.
5. **Attachments.** Export only through approved provider mechanisms. Copy bytes to private experimental storage, verify size and SHA-256, revalidate formats/limits, obtain a real CLEAN scan verdict before availability if scanning is required, and preserve source-to-target attachment IDs in a restricted manifest. Signed URLs are temporary and are not durable identity.
6. **Idempotent import and checkpointing.** Use a migration-run ID plus `(sourceProvider, sourceConversationId, sourceMessageId)` uniqueness. Record per-conversation checkpoint and counts only after a batch commits. Re-running a batch must compare the canonical source hash and skip an identical import; differing content under the same source identity stops with a conflict. Preserve original source ordering while assigning experimental sequences deterministically.
7. **Cutover.** Rehearse synthetic export/import first. For any later authorized test cohort, freeze writes or use a tested single-writer handoff, record a final high-water mark, drain committed operations, import and validate through that mark, switch read/write routing, then verify authorization and attachment access. Never leave both providers writable for the same conversation.
8. **Partial failure and reconciliation.** Keep source data immutable. Resume from committed checkpoints; do not clear and reimport a partially written target with destructive flags. Compare message/mutation/attachment counts, high-water marks and digests. Quarantine mismatches and leave the source provider authoritative until an operator resolves them.
9. **Rollback.** Stop experimental writes first. Reconcile all experimental-only committed messages, mutations, and attachments after the cutover high-water mark. If they cannot be safely imported to Stream, do not switch writes and pretend history is complete; preserve them in restricted read-only access under the experimental provider until a product/owner decision. A provider flag alone is not rollback. Assign a rollback owner and explicit go/no-go checks before any test cutover.

Not exercised: live Stream export, real identity mapping, attachment export, import adapter, high-water freeze, reconciliation, rollback, or dual-provider routing. Those require a dedicated test app, provider authorization, and a synthetic end-to-end migration fixture before any real-data plan.

## Verification in this execution

Commands executed (from the stated workspace directory):

```powershell
# backend; disposable test configuration, dotenv excluded
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 --testNamePattern='measures' tests/experimental-direct.integration.test.ts tests/experimental-group-messaging.integration.test.ts
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-attachment-audit.test.ts
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat.browser.test.ts
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 --testNamePattern='keeps the direct workspace controls' tests/experimental-chat.browser.test.ts
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat-backup.integration.test.ts

# web component regression
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 src/test/experimental-chat.test.tsx src/test/experimental-direct.test.tsx src/test/experimental-voice.test.tsx src/test/stream-message-composer-moderation.test.tsx src/test/academic-moderation-section.test.tsx

# repository root
npm run build -w backend
npm run build -w web
git -c core.fsmonitor=false -c core.safecrlf=false diff --check
```

The browser suite command was run once with `EXPERIMENTAL_BROWSER_BINARY` set to installed Chrome and once to installed Edge. The viewport-pattern command was likewise run once per browser. The backup command used explicit user-profile paths for `MONGODUMP_BIN` and `MONGORESTORE_BIN`; exact PowerShell setup and paths are in [the backup/restore guide](EXPERIMENTAL_CHAT_BACKUP_RESTORE.md). Targeted lint command:

```powershell
node ../node_modules/eslint/bin/eslint.js tests/experimental-chat.browser.test.ts tests/helpers/experimental-browser.ts tests/experimental-attachment-audit.test.ts tests/experimental-chat-backup.integration.test.ts
```

| Check | Result |
|---|---|
| DM/group benchmark command (`--testNamePattern='measures'`) | 2 selected tests passed; 39 unrelated cases skipped by filter; zero measured operation failures. |
| Chrome 157 full browser suite | 6/6 passed. |
| Edge 157 full browser suite | 6/6 passed. |
| Chrome narrow viewport test | 1/1 passed; six unrelated browser tests filtered. |
| Edge narrow viewport test | 1/1 passed; six unrelated browser tests filtered. |
| Synthetic historical attachment aggregation | 1/1 passed. |
| Focused backend regression | 113 passed, 1 skipped across 10 files. The one skip was the backup test in that batch because executable paths were not supplied; the separately run backup rehearsal passed 1/1 using explicit tools. |
| Focused frontend regression | 50/50 passed across five files. |
| Backend and frontend production builds | Passed in the immediately preceding verification. Frontend reports the existing Vite large-chunk advisory. |
| Targeted ESLint and Git whitespace check | Passed before this program's added viewport test; rerun is listed as a final check below. |

The browser build and tests use synthetic identities, disposable data, installed Chrome/Edge, fake microphone capture, and loopback-only fixtures. Local test success does not establish production scale, live provider parity, physical device behavior, or production disaster recovery.

## Next engineering priorities

1. If the native restore issue reappears in a different supported deployment, capture bounded tool output, server logs, current operations, and process samples there; the local async fixture currently passes both native and metadata-rebuild strategies.
2. Assign an operator and approve a signature-age threshold; add monitored update freshness and outage procedures before mandatory scanner activation.
3. Obtain explicit pilot database authorization before running the aggregate-only historical attachment audit.
4. Perform real Android/iOS/Safari and physical microphone checks with the manual results template; keep experimental eligibility restricted meanwhile.
5. Before any multi-instance use, test change-stream interruption/oplog-token expiry, cross-instance typing policy, connection and transfer caps, scheduled cleanup ownership, allowlist/account revocation during rolling restart, polling affinity, and sustained database pool/fanout load. Keep cleanup to one designated worker until its multi-worker strategy is rehearsed.
6. Rehearse a synthetic Stream export/import manifest and rollback adapter in a dedicated test app before considering any migration.
7. Establish an approved backup owner, encryption/retention requirements, RPO/RTO, and repeated restore drills.

## Final isolated readiness follow-up — November 22, 2026

| Readiness class | Status | Evidence / remaining boundary |
|---|---|---|
| Locally verified functionality | VERIFIED for the tested subset | Migration failure injection: two tests passed on separate synthetic source/destination replica sets. Focused suite: 7 files / 51 tests passed; latest direct suite: 29/29 including partial GridFS-delete interruption and retry. Separate 67-second low-rate mixed DM/group workload passed 1/1 with 59 operations and no failures. Earlier Chrome/Edge, GridFS/ClamAV, and backup/restore evidence remains separately recorded. |
| Locally unverified engineering behavior | PARTIALLY VERIFIED | Actual MongoDB change-stream error and invalid/expired resume-token recovery were not induced. True process death mid-transaction and real storage outage remain unverified. The sustained workload was low concurrency and is not a capacity test. |
| Operational decisions requiring approval | BLOCKED | Scanner operator and signature freshness threshold remain unassigned/unapproved; historical attachment audit target remains unidentified; production backup owner and RPO/RTO are not approved; cleanup ownership must remain designated single-worker. |
| Physical-device testing | NOT VERIFIED | Android Chrome, iOS Safari, desktop Safari, physical microphones, native file pickers, real mobile keyboard/background behavior remain pending. |
| Live-provider and production migration | NOT VERIFIED / BLOCKED | No live Stream export/import, provider-routing change, production reconciliation, campus rollout, or production rollback was performed. Stream stays primary. |

The two-instance relay scenario proves the durable feed repairs a deliberately stopped relay and that relay restart resumes later hint delivery. It is not evidence of recovery from an actual MongoDB/oplog event-stream failure. The migration rollback-failure fixture leaves ownership with the experimental side but disables writes and marks retained data read-only; human-reviewed reconciliation remains necessary before Stream can regain writes.
