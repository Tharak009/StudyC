# Experimental Chat Phase 9 reliability

## Recovery and failure boundaries

- REST and Socket.IO share one send service. A successful acknowledgement means the message, conversation state, attachment claims, and mutation records committed with majority write concern. Acknowledgements provide no delivery or read guarantee. A stable client UUID plus the sender and conversation identifies a retry. Replaying the same payload returns the canonical message. Reusing the key for different content returns a conflict. Conversation previews and sequences roll back with failed writes.
- A socket hint can be missing, duplicated, or reordered. The client uses the last server cursor, polls even while disconnected, and ignores hint sequence values as a source of state. It accepts one recovery request at a time, processes up to four pages per burst, and pauses 250 ms before draining further pages. Idle recovery polls every five seconds. Failed requests back off from two to 30 seconds, and HTTP 429 pauses recovery for one minute. Change queries have an eight-second request timeout. HTTP sends have a twelve-second request timeout. The socket client has five automatic reconnection attempts with jitter.
- The server checks for gaps at the start, interior, and tail of a bounded mutation page. A cursor ahead of the conversation, for a different conversation, or crossing a missing change produces `CHAT_RESYNC_REQUIRED`. If the client gets this response, it drops its cached timeline and thread view and requests a fresh snapshot. A second invalid result backs off without repeatedly reloading history. Older creation-only cursors stay supported. Legacy messages appear in history even if they predate the mutation feed. The pilot has no mutation-feed expiration job.
- Message revisions and tombstones prevent a stale response from making deleted text or attachment controls visible. Account and conversation changes abort outstanding recovery requests. An unsent draft and its retry UUID remain in memory for the open workspace. Refresh loads committed history without automatically resending anything. A draft that never committed is lost on refresh. A stale retry envelope cannot be reconstructed from text without intentionally retaining private draft data across reloads.
- Sends and supported mutations recheck the current account, conversation and operation-specific permissions before the transaction and after staging changes, before commit. Policy is reapplied to new group text and edits before commit. Socket sends also recheck JWT session state before committing. An operation can still commit if authorization or policy changes **after its final applicable check**. Group initialization rechecks lifecycle and membership before committing. Reads and new downloads reauthorize independently. Downloads perform a second access and attachment check after opening the private stream. Already-started streams and local copies are outside this boundary.
- A failed authorization lookup withholds further protected operations and hints. A confirmed permission denial revokes the subscription. A database error during group or conversation subscription revalidation does not by itself assert that the user lost membership. A failed account/session recheck still disconnects the socket. During a storage outage the HTTP path can return a temporary error and the browser can retry using the same key.

## MongoDB and resource usage

| Query | Index or bound |
|---|---|
| Direct inbox | Direct type, participant, last activity and ID. The response filters blocked and inactive peers with batched lookups after a bounded page. Filtered pages retain the raw cursor. |
| Group lookup | Unique partial `groupId` index for group conversations. Current membership uses unique `communityId, userId`. |
| Timeline and thread | Unique `conversationId, sequence` plus `conversationId, threadRootId, sequence`. Page sizes remain bounded and ordered by message sequence. |
| Changes | Unique `conversationId, changeSeq`. A caught-up reader skips the empty change and empty message scans but still reauthorizes and reads the appropriate read state. |
| Reactions and receipts | Reaction index begins with the bounded page's message IDs. Read state uses unique `conversationId, userId`. Group receipts remain viewer-only. |
| Attachments and cleanup | Unique upload identity and account slot indexes, `conversationId, messageId` for retirement, `expiresAt` for the next eligible cleanup row, and TTL for purged metadata. GridFS private bucket has its own file and chunk records. |

MongoDB transactions still serialize sequence allocation on each conversation row. The benchmark compares this contention with sends spread across two conversations. No index changes were needed for the sampled workload. Each additional index would add write and storage overhead and should be justified against a larger representative fixture or approved anonymized plans. The topology probe coalesces in-flight calls and caches success for five seconds per Mongoose database object and failure for one second. The actual write still requires a successful transaction. No permission data is cached by this probe.

Experimental chat uses MongoDB-backed fixed-window budgets of 60 write attempts per account per minute across REST and Socket.IO, and 150 protected-content HTTP reads per minute. Upload staging has a shared 16 attempts per account per 15 minutes; downloads have a shared 45 requests per account per minute. Socket limits still include four connections and 30 handshake attempts per eligible account per minute, one selected conversation and one discovery group per socket, up to two in-flight sends and an event burst limit. Upload concurrency (four per process), staged-file quota (eight per account), and download concurrency (six per account, 16 per process) remain local caps. Room and session cleanup remove listeners, timers, and account/socket mappings. Connection attempt pruning runs at most once per minute on an eligible handshake. Room fanout rechecks current permission per recipient, so group activity increases authorization load.

The attachment sweeper moves expired rows to `PURGE` under an atomic five-minute lease. It checks for a live linked message before deleting private bytes. Expired leases can be taken again. GridFS deletion can be retried when only the file record or only chunks were removed. The final metadata update is conditional on the lease still matching. Each sweep is bounded by item count and its start-work deadline. One dedicated worker is the preferred first multi-instance setup. If multiple workers become necessary, keep atomic acquisition, use a unique lease owner or fencing token, choose a lease longer than observed bounded storage work, and test retry after termination between byte removal and metadata update.

Set `EXPERIMENTAL_CHAT_DIAGNOSTICS=true` in development or test to log aggregate sample counts, total and maximum milliseconds, transaction callback retries, storage and cleanup errors, selected rate-limit rejections, and active socket and conversation-subscription gauges. The report runs at most once per minute. It contains fixed fields and no identities, credentials, message text, or attachment bytes. The default is off. Counts are local to each process. Transaction retries count callback reruns and exclude driver-internal commit retries.

## Local benchmark and fault tests

Run from `backend` on a machine that can start an isolated MongoDB replica set and bind localhost sockets. Use the MongoMemoryServer binary from its existing trusted cache. The commands use a nonexistent dotenv path to avoid reading the normal development configuration and prevent cloud-storage use.

```powershell
New-Item -ItemType Directory -Force '.test-tmp' | Out-Null
$env:DOTENV_CONFIG_PATH = Join-Path (Get-Location) '.test-tmp/no-dotenv'
$env:STORAGE_MODE = 'LOCAL'
$env:B2_ENABLED = 'false'
$env:TEMP = (Resolve-Path '.test-tmp').Path
$env:TMP = $env:TEMP
$env:UPLOAD_DIR = Join-Path $env:TEMP 'phase9-fixture-uploads'
$env:EXPERIMENTAL_CHAT_BENCHMARK = 'true'
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 --testNamePattern='measures' tests/experimental-direct.integration.test.ts tests/experimental-group-messaging.integration.test.ts
Remove-Item Env:EXPERIMENTAL_CHAT_BENCHMARK
```

The harness creates its own disposable replica sets and loopback listeners. It emits `CHAT_BENCHMARK` and `CHAT_QUERY_PLAN` records with sample counts, successful and failed calls, elapsed milliseconds, throughput, average and percentile latency, Node CPU milliseconds, and RSS before/after. p95 is reported from 20 samples and p99 from 100. RSS is a process sample, not a peak. Node CPU excludes the MongoDB process. Deliberate authorization denials count as successful checks when the expected status is returned. The separate regression tests cover loss of a committed response and hint, retry deduplication, cursor gaps, access races, and competing cleanup workers. Run the full suites without the benchmark flag so workload traffic does not consume the test accounts' rate budgets.

### Measured baseline

One Windows run used Node 22.17.0, eight logical CPUs available to Node, MongoDB 7.0.24 with WiredTiger and one replica-set member, loopback HTTP/WebSocket, up to four simulated users per workload, and 500 seeded legacy messages for history. The test-name filter deliberately selected the two workload tests. Both passed with 484 measured operations and zero failed requests. Concurrent test processes can affect wall time. These are local fixture measurements and should not be used as production capacity estimates.

| Workload | Users / parallel requests | Passed/failed | Duration ms | Ops/sec | Avg / p50 / p95 / p99 ms | Node CPU ms | End RSS MiB |
|---|---:|---:|---:|---:|---|---:|---:|
| Uncached topology probe | 0 / 1 | 100/0 | 380.05 | 263.12 | 3.79 / 2.51 / 7.88 / 14.33 | 406 | 97.34 |
| Cached topology check | 0 / 1 | 100/0 | 17 | 5883.39 | 0.17 / 0.07 / 0.13 / 0.31 | 16 | 97.62 |
| Shared DM sends | 2 / 4 | 32/0 | 7919.72 | 4.04 | 965 / 619.85 / 3212.94 / — | 6032 | 99.62 |
| DM sends across two conversations | 4 / 4 | 24/0 | 3453.51 | 6.95 | 510.39 / 469.42 / 710.94 / — | 2172 | 105.2 |
| Idempotent DM retry | 2 / 4 | 24/0 | 888.19 | 27.02 | 146.6 / 152.53 / 167 / — | 780 | 106.39 |
| Older DM page | 2 / 4 | 32/0 | 1618.12 | 19.78 | 195.78 / 194.56 / 276.75 / — | 1328 | 111.12 |
| DM catch-up | 2 / 4 | 24/0 | 1124.86 | 21.34 | 183.09 / 185.31 / 277.27 / — | 985 | 116.07 |
| Stage small GridFS files | 1 / 4 | 8/0 | 1154.27 | 6.93 | 523.53 / 491.51 / — / — | 1249 | 135.65 |
| Authorized GridFS download | 2 / 4 | 24/0 | 1557.71 | 15.41 | 257.08 / 251.87 / 291.01 / — | 1563 | 135.75 |
| Recover mixed mutations | 2 / 4 | 20/0 | 966.21 | 20.7 | 187.67 / 185.43 / 234.83 / — | 1079 | 137.14 |
| Recover committed file references | 2 / 4 | 20/0 | 896.6 | 22.31 | 176.92 / 180.87 / 188.6 / — | 890 | 138.91 |
| Group subscription | 3 / 3 | 3/0 | 90.32 | 33.21 | 84.71 / 84.36 / — / — | 109 | 109.04 |
| Shared group sends and hints | 3 / 3 | 24/0 | 7898.97 | 3.04 | 948.33 / 746.29 / 1846.99 / — | 8829 | 144.8 |
| Group sends across two conversations | 4 / 4 | 24/0 | 5410.6 | 4.44 | 871.77 / 879.07 / 1147.58 / — | 5328 | 168.05 |
| Group reconnect recovery | 3 / 4 | 24/0 | 1992.19 | 12.05 | 329.76 / 321.94 / 455.96 / — | 1766 | 178.02 |
| Revoked group recovery (expected 403) | 1 / 1 | 1/0 | 88.31 | 11.32 | 88.27 / 88.27 / — / — | 94 | 171.87 |

Every sampled query plan used an index scan with no blocking sort in the winning plans. Older history and the mutation page each examined 26 documents and 26 keys for 26 rows. Attachment ownership examined eight of each for eight rows. Group and membership lookup, inbox, thread, reactions, read state and the next cleanup candidate each examined one key and one document. Across these small plan samples the reported database execution time was 0–2 ms. The older history sample does not establish which index is most efficient for highly threaded conversations. The sampled latency and throughput separate same-conversation contention from independent conversations imperfectly. Group samples also differ by transport and fanout. No schema or index changes were made.

### Restart and fault coverage

The ordinary direct integration suite closes an isolated HTTP and Socket.IO server after it commits a send and drops the HTTP response. The test also rejects its notification callback, reconnects to the same database, verifies mutation recovery, and retries with the original UUID. A separate physical MongoDB restart check runs the same test with an additional fixture stop/start that preserves its temporary data directory. Windows debug output showed the prior child process emit `close` after the next process's startup listeners were attached. The fixture now waits for `close` before starting the next MongoDB process. Run this check alone with the earlier fixture environment so a native startup failure cannot contaminate the rest of the suite.

```powershell
$env:EXPERIMENTAL_CHAT_RESTART_MONGOD = 'true'
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 --testNamePattern='recovers a committed send' tests/experimental-direct.integration.test.ts
Remove-Item Env:EXPERIMENTAL_CHAT_RESTART_MONGOD
```

Fault injection also verifies that a temporary topology probe error returns storage unavailable and retries, repeated cleanup workers cannot claim the same unexpired lease, an interrupted HTTP upload leaves an orphan chunk that the sweeper removes, and a block committed during download setup destroys the private stream before it is returned. Group archive, membership removal, DM blocking, academic policy updates and experimental-gate revocation are injected before transaction commit. Multi-node failover and abrupt termination of a production backend process remain outside the exercised environment.

## Multi-instance plan

The installed Socket.IO server is 4.8.3 and still uses its in-memory adapter. Experimental change hints now cross processes through MongoDB change streams, and request budgets use shared MongoDB counters. Socket membership maps, typing, connection/session counts, and active-transfer caps remain process-local; an adapter alone would not share these process-owned states.

| Candidate | Capabilities | Failure behavior and operating cost |
|---|---|---|
| Socket.IO MongoDB adapter | Change-stream fanout with bounded capped or TTL event storage. Supports connection-state recovery from adapter 0.3.0. | Reuses a replica set, adding writes, retention, and change-stream load alongside chat traffic. Fault-test the actual driver/adapter combination for pauses and resumed streams. [MongoDB adapter](https://socket.io/docs/v4/mongo-adapter/) |
| Redis Pub/Sub adapter | Low-latency fanout with no persistent adapter event log. Connection-state recovery is unavailable. | Redis outages can leave only local clients receiving hints. Requires Redis availability, private networking, ACLs and reconnection testing. [Redis adapter](https://socket.io/docs/v4/redis-adapter/) |
| Redis Streams adapter | A bounded stream can resume after temporary Redis interruptions, subject to retention. Supports Socket.IO connection-state recovery. | Adds Redis stream and session storage, trimming and monitoring. Replay must never be treated as fresh authorization. [Redis Streams adapter](https://socket.io/docs/v4/redis-streams-adapter/) |

Keep the pilot single-instance until measurements justify more nodes. Pilot MongoDB first if spare replica-set capacity is demonstrated. Keep hints content-free inside the trusted adapter layer, and deliver only from the receiving node after current local socket, account and conversation checks. Keep the mutation feed authoritative. A trimmed stream or lost hint falls back to normal recovery. Use sticky sessions at the load balancer if polling stays enabled. [Socket.IO multiple-node guide](https://socket.io/docs/v4/using-multiple-nodes/)

A follow-up two-instance test now verifies cross-node hint filtering, shared request budgets, hint deduplication, durable recovery, and restart behavior without a Socket.IO adapter or external service. Further work should test adapter interruption (the current relay uses MongoDB change streams), JWT rotation and allowlist changes, polling affinity, connection-pool pressure, ephemeral typing, and scheduled cleanup ownership. Authentication and clock settings must agree across nodes. Define per-instance connection pools and MongoDB change-stream/read budgets before deployment. No external adapter or infrastructure was activated.

## Pilot rollout blockers

- **Resource authorization.** The resource guide and integration assertion require membership for a named community. The inherited public-community Vault branch grants a non-member HTTP 201 where the test expects 403. The source and history do not resolve the product intent. Option A requires membership for named public communities and preserves a designated Academic Vault exception. Option B permits non-member contributions to named public communities and explicitly defines resource visibility and access rules. Keep the existing service and assertion until the project owner chooses. [Resource guide](resource-sharing.md)
- **Malware scanning.** The development preset leaves real scanning inactive. Structural validation still runs. A local adapter must consume the bounded private byte stream with a 15-second deadline, report clean only after scanning the complete stream, terminate or cancel safely, and distinguish infection from timeout and unavailability. Before widening the pilot, pin and document the scanner version and definition freshness, startup, least-privilege local connectivity, readiness probe and fail-closed outage verification. No scanner executable was found in the checked Windows command/install locations. The required-scan mode still denies uploads and distribution when an approved clean verdict is unavailable. Mock outcomes do not verify a live scanner. Academic moderation evaluates text and captions only.

| Voice environment | Verification |
|---|---|
| Windows Chrome and Edge, headless fake microphone | Phase 8 verified localhost recording and PCM WAV conversion, playback and cleanup with a synthetic microphone. |
| Frontend unit tests | Permission denial, unsupported formats, recording cleanup and draft handling use simulated browser APIs. |
| Firefox, desktop Safari, Android Chrome, iOS Safari, physical microphones | Device verification pending. |

On each device, record on localhost or HTTPS, deny then grant permissions, stop manually and at the 60-second limit, play and pause, background the tab, interrupt recording, cancel upload, reconnect and play a saved note, and confirm the microphone indicator turns off. Record browser and OS versions and real versus synthetic capture.

## Coordinated readiness follow-up — November 18, 2026

The latest bounded benchmark reran the existing `measures` cases with dotenv excluded, local storage, and a disposable one-member MongoDB 7.0.24 WiredTiger replica set. Node was 22.17.0 on Windows with eight logical CPUs. The direct and group shared-conversation workloads completed 32 and 24 sends respectively with zero failures at 12.24 and 4.57 sends/sec; independent-conversation workloads completed 24 sends each with zero failures at 15.40 DM sends/sec and 9.57 group sends/sec. Shared traffic had higher p95 latency (DM 907.02 ms; group 1,125.24 ms) than independent traffic (DM 321.93 ms; group 506.22 ms). These are test-fixture measurements, not capacity guarantees; p99 is omitted for these small sample sizes. The two selected benchmark cases passed; 39 other test cases were filtered by the test-name pattern.

Sampled inbox, history, thread, change-feed, reactions, read state, attachment ownership/cleanup, group lookup and membership plans used bounded index scans. No index change was justified.

### Two-instance experimental chat verification — November 18, 2026

`backend/tests/experimental-chat-two-instance.integration.test.ts` starts two independent Node backend processes, each with its own HTTP and Socket.IO listener on loopback, against one disposable MongoDB 8.0.4 replica set. The parent fixture uses synthetic accounts/community memberships and a no-dotenv process configuration. No Stream/LiveKit connection or remote database is used. The single test passed. It exercised direct and group conversations, 8 concurrent same-conversation sends across processes, a duplicated retry key, a reply/thread, edit, tombstone, reaction, group mute/removal, DM blocking, suspension denial, a private attachment upload/claim/download, competing expired-file sweeps, and an instance-A restart while B remained available.

The database was consistent across both processes: B read A's committed DM and group sends and their mutation state; concurrent writes received unique sequences; the same-key cross-process retry returned one canonical message; restored history/tombstone/thread and mutations were visible; the authorized participant downloaded identical attachment bytes through B while an unrelated account received 403. Group reads remained available while muted, sends were denied, and after removal B's socket received `conversation:accessRevoked` and its later read/write requests returned 403. DM blocks and a suspended account were independently rejected by the handlers. Both cleanup workers were triggered concurrently; the expired staged file reached PURGED with GridFS file/chunks removed, while the live ATTACHED file remained present.

The initial run measured initial DM HTTP send 177 ms; 8 concurrent sends through A/B 1,223 ms total; commit-to-history-read through the other process 170 ms; membership-change-to-revocation event 169 ms; stopping/restarting A and reconnecting its client 6,442 ms. A follow-up run measured 187 ms, 1,030 ms, 166 ms, 124 ms and 7,319 ms respectively. These are single-run fixture measurements, not throughput or failover targets. p50/p95/p99 are not claimed. The test sampled no useful CPU/memory profile and did not inject a database outage.

At the time of the initial experiment, cross-process live fanout was missing and rate windows were process-local. A follow-up implementation and isolated verification are recorded below. Cross-process typing remains unavailable. Subscription and transfer concurrency caps remain local. Session/membership operations were reauthorized against shared records; DM block/account revocation socket timing and allowlist updates remain incompletely measured.

The cleanup lease safely serialized two simultaneous sweeps in this fixture. The production scheduler's duplicate interval and crash recovery across independently started full application servers were not separately exercised. Multi-instance deployment remains **BLOCKED** pending longer-duration and capacity testing, cross-instance typing, process-local connection/transfer caps, load-balancer behavior, and a designated cleanup-worker operating model.

### Shared coordination follow-up — November 18, 2026

Two coordination gaps were addressed using the existing transaction-capable MongoDB replica set; no adapter, broker, Redis, or other service was added.

**Change hints:** each backend watches inserts to `experimental_chat_changes` through one MongoDB change stream. The pipeline exposes only the conversation identifier and monotonically increasing change sequence to the in-process dispatcher. It does not forward message text, mutation payloads, or attachment data. The receiving process runs the existing local hint publisher, which recomputes the audience and rechecks each connected account's current session and conversation authorization before emitting. A bounded five-second per-process deduplication cache suppresses the same conversation/sequence arriving through both the local post-commit path and change stream. A notification is only a hint; missed events remain recoverable from the MongoDB mutation feed. The driver resumes transient change-stream interruptions; unrecoverable stream errors trigger a one-second reconnect attempt. On process restart, clients must recover from the durable cursor rather than depend on an in-memory stream token. If oplog retention expires a resume token, a live hint can be missed, but durable history remains authoritative. No production latency guarantee is inferred from this fixture.

**Shared rate budgets:** the existing message, read, upload, and download budgets now use atomic MongoDB counter documents in `experimental_chat_rate_limits`, with an expiry index. The write bucket uses the same account key for REST and Socket.IO. Each increment is a single-document pipeline update; MongoDB unavailability rejects the operation and does not fall back to local counters. Expiry is fixed-window behavior, matching existing limits: 60 message-write requests/minute, 150 read requests/minute, 16 upload attempts/15 minutes, and 45 download requests/minute. The unit fixture tested 100 concurrent increments across two store objects, per-account isolation, expiry, reset, and fail-closed behavior. Two backend workers split 62 message-write attempts and 18 upload attempts; the shared limits rejected 2 in each case. The test confirmed rejected message attempts did not create messages or advance the target conversation sequence. HTTP limiter database failures flow through the normal generic 503 error path; socket write-store failures are acknowledged as storage unavailable.

**Cross-instance result:** the disposable two-instance test now received one DM hint on B after A committed, then a group hint on B after A committed. The DM notification arrived in 242 ms in the first follow-up and 79 ms in the repeat run. An unrelated account could not subscribe to the group and received no event. Deduplication limited the peer's first commit to one hint. After an instance restart, durable cursor recovery still returned committed mutations. These are observations from local runs, not an availability or latency SLO.

**Typing and cleanup:** typing remains ephemeral and process-local; MongoDB change-feed notifications do not provide a safe typing transport, and no temporary typing records or broker were added. Cross-instance typing is pending a separately approved ephemeral transport design. Concurrent explicit cleanup sweeps remained safe in the disposable fixture because of the existing MongoDB lease. For a future multi-instance deployment, designate one cleanup worker as the normal owner and retain the lease as fencing against accidental overlap; automated scheduler ownership and lease takeover after real process crashes still require a dedicated rehearsal.

**Measured follow-up sample:** initial DM send 187 ms; cross-instance DM hint 242 ms; eight concurrent sends 1,030 ms total; commit-to-history read through the other process 166 ms; membership revocation observation 124 ms; stop/restart/reconnect 7,319 ms. The same-instance write probe returned one 429; the split 62-write probe returned two 429s; split upload attempts returned two 429s. Single-run synthetic values only; no p50/p95/p99 or production capacity conclusion is claimed. The test passed 1/1, and the focused shared-counter fixture passed 3/3.

**Repeat verification — November 19, 2026:** the cross-instance DM hint arrived in 79 ms and 78 ms on two repeat runs. The latest run measured initial send 59 ms; eight concurrent sends 558 ms; cross-process history read 84 ms; membership revocation observation 164 ms; stop/restart/reconnect 2,193 ms. Split REST write attempts returned 2/62 rate rejections, split upload attempts returned 2/18, and an additional mixed-path probe (31 REST attempts on A followed by 30 Socket.IO writes on B for one account) produced 29 persisted socket messages and one shared-budget rejection, with no sequence beyond the committed count. The focused DM/group/rate/two-instance suite passed 43/43 across four test files; after adding the mixed REST/Socket.IO check, the two-instance file passed 1/1 again. These local samples remain too small to define service targets.

Reproduce from `D:\ComStudy\backend` with the project's already available MongoDB test fixture binaries:

```powershell
$env:DOTENV_CONFIG_PATH = Join-Path (Get-Location) '.test-tmp/no-dotenv'
$env:JWT_ACCESS_SECRET = 'two-instance-test-secret-01234567890123456789'
$env:EXPERIMENTAL_CHAT_ENABLED = 'true'
$env:EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = 'false'
Remove-Item Env:EXPERIMENTAL_CHAT_CLAMD_PORT -ErrorAction SilentlyContinue
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat-two-instance.integration.test.ts
```

The test internally starts and stops the two Node workers and the disposable replica set, and removes the fixture database when Vitest finishes. It must run with loopback access. The same no-dotenv setup was used for the combined DM/group/attachment regression command; no backend runtime environment file is needed.

### Native MongoDB index-restore diagnostic

On November 18, 2026, `mongorestore` 100.20.1 native index restoration was rerun against fresh disposable MongoDB 8.0.4 replica sets with bounded asynchronous process handling. Three async runs completed successfully (2,270 ms, 2,945 ms, and 2,689 ms); the latest restored 36 documents and created both GridFS chunks indexes. Server logs showed successful index-build phases. A short `$currentOp` poll did not capture an active build. In contrast, the test's synchronous `spawnSync` diagnostic timed out twice at 30,028 ms and 30,030 ms while restore output was in the index phase; blocking the test event loop made live `$currentOp` and resource sampling unavailable. Evidence suggests a synchronous test-harness/process interaction, but does not establish its lower-level cause. The original chunks-index stall was not reproduced with the corrected async runner. The metadata-driven `--noIndexRestore` fallback also passed independently, rebuilding and comparing all 34 index specs. These bounded fixture results verify native restore for this local setup; they do not establish production restore timing. See [the backup/restore guide](EXPERIMENTAL_CHAT_BACKUP_RESTORE.md) for commands and detailed measurements.

The browser harness now checks the direct-message composer at 390×844 and 844×390. This viewport check passed once in Chrome 157 and once in Edge 157. It verifies layout bounds only; it is not Android/iOS, touch, real-keyboard, or physical-device testing.

## Phase 9 file inventory

| Area | Files and purpose |
|---|---|
| Conversation service and recovery | `backend/src/modules/experimental-chat/{change-feed,direct-service,direct-storage,direct-routes,message-mutations}.ts` for cursor validation, empty-query elimination, topology checks, shared transaction instrumentation and route timings. |
| Socket and transfer lifecycle | `backend/src/modules/experimental-chat/{socket,direct-socket,group-subscription,rate-limits,attachment-routes,attachment-service}.ts` for connection bookkeeping, permission checks during revalidation and diagnostic counters and timings. |
| Diagnostics | `backend/src/modules/experimental-chat/diagnostics.ts`, `backend/src/config/env.ts` and `backend/.env.example` for disabled-by-default process-local metrics. |
| Browser | `web/src/features/experimental-chat/{useDirectHistory,socket,direct-api}.ts` and `ConversationView.tsx` for retry scheduling, request timeouts, resnapshot and reconnection recovery. |
| Regression and workloads | `backend/tests/{experimental-direct.integration,experimental-group-messaging.integration,experimental-chat-diagnostics}.test.ts`, `backend/tests/helpers/experimental-chat-benchmark.ts`, and `web/src/test/{experimental-chat,experimental-direct}.test.tsx`. |
| Documentation | `docs/EXPERIMENTAL_CHAT.md` and `docs/EXPERIMENTAL_CHAT_RELIABILITY.md`. |

## Verification commands

Backend regression from `backend` with the fixture environment above and both opt-in flags unset.

```powershell
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat-diagnostics.test.ts tests/experimental-attachment-files.test.ts tests/experimental-direct.integration.test.ts tests/experimental-group-messaging.integration.test.ts tests/experimental-community.integration.test.ts tests/experimental-chat.test.ts tests/auth.integration.test.ts tests/communities.integration.test.ts tests/security-middlewares.test.ts tests/socket-notification.test.ts tests/academic-classifier.test.ts tests/academic-moderation.model.test.ts tests/academic-moderation.integration.test.ts tests/stream-academic-moderation.test.ts tests/stream-academic-moderation.route.test.ts tests/storage.test.ts tests/upload-initiate-route.test.ts tests/resource.integration.test.ts
```

Frontend regression from `web`.

```powershell
npm exec --no -- vitest run --maxWorkers=1 src/test/experimental-direct.test.tsx src/test/experimental-chat.test.tsx src/test/experimental-voice.test.tsx src/test/stream-message-composer-moderation.test.tsx src/test/academic-moderation-section.test.tsx src/test/token-service.test.ts src/test/upload-engine.test.ts
```

The backend regression ran 18 files with 192 tests passed, one failed and one skipped. The failure is the named public-community resource upload check, which returned 201 instead of 403. The skipped test requires live B2 storage. All selected experimental chat tests passed. Frontend tests passed 58 of 58. The separate MongoDB process restart passed its selected test and filtered out 23 unrelated tests. The isolated benchmark passed both selected tests and filtered out 34 regression tests in that run.

The backend TypeScript build (`npm run build -w backend`), web production build (`npm run build -w web`), targeted ESLint (`npm exec --no -- eslint` with the changed TypeScript files), and `git diff --check` with added-file whitespace checks passed. Vite reported the main bundle size warning. The build used `GOMAXPROCS=2` and `GOMEMLIMIT=512MiB` for its process. A separate test-inclusive check (`node ../node_modules/typescript/bin/tsc --project tsconfig.json --noEmit` from `backend`) reported 21 diagnostics in existing academic moderation and Vault test files and the web resource page imported by a Vault test. It reported none in the Phase 9 files. No live provider was used.

## Final isolated failure-path follow-up — November 22, 2026

The synthetic migration harness now records checkpoint behavior and failure reconciliation: a committed batch can be replayed without duplicating rows, later rows resume from the saved index, missing identities/bytes and unsupported data produce explicit quarantine statuses, and a conflicting source ID is not overwritten. A synthetic partial GridFS chunk was removed without creating attachment metadata. If post-cutover rollback reconciliation fails, the test-only owner disables writes and preserves the experimental record as read-only; it does not return ownership to Stream. These are test-harness assertions, not a production importer.

The existing two-instance integration test was extended to stop instance B's MongoDB change relay while B remained online. A DM message committed on A produced no immediate hint while B's relay was stopped. B recovered the content-free mutation event and canonical message using the durable change-feed cursor. After the relay restarted, a subsequent commit generated a cross-instance hint. This verifies missed-hint recovery and process relay restart. It does **not** force an actual MongoDB change-stream error, replica-set outage, or invalid/expired oplog resume token; those cases remain NOT VERIFIED.

Cleanup-worker tests cover lease ownership, a failed worker lease followed by retry, an interrupted delete after GridFS file-metadata removal with later chunk-cleanup retry, partial orphan-chunk cleanup, and concurrent sweeps from two backend workers while protecting committed GridFS content. Keep one designated cleanup worker operationally until scheduled multi-worker recovery and fencing are explicitly rehearsed.

An opt-in duration-bounded mixed workload was run on November 22, 2026. It lasted 67,027 ms across five conversations (three DMs and two groups), with 59 successful operations and zero failures: 55 sends, two edits, and two reaction writes (one reaction was idempotent on repeat). It observed 0.88 operations/sec, average latency 463.47 ms, p50 482.17 ms, p95 630.14 ms; p99 was omitted because fewer than 100 latency samples were collected. There were 58 durable mutation records, 55 messages with valid contiguous sequences, and the reconnect recovery cursor checks passed. Node RSS moved from 112.45 MiB to 110.12 MiB; Node CPU time was 9,140 ms. Environment: Windows x64, Node v22.17.0, 8 logical CPUs, one-member disposable WiredTiger replica set. CPU model was unavailable to the process. Transaction retry count is not exposed by current diagnostics. This was a low-rate correctness/reliability workload, not high-concurrency stress, and is not a capacity or production performance estimate. Shared rate-limit behavior was separately covered by the 3 rate-limit tests in the focused suite; the workload stayed well below per-account limits.
