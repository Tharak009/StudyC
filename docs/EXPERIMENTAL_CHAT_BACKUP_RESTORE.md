# Experimental chat backup and restore rehearsal

## Status — isolated rehearsal completed November 18, 2026

An isolated logical backup and restore completed against two distinct, disposable, loopback-only MongoDB 8.0.4 replica sets. The synthetic run restored 13 collections, compared all documents and 34 index definitions, verified 4 GridFS file/chunk pairs by size and SHA-256, and passed restored-application reads, authorization, attachment download, message persistence, and idempotent retry checks. This is local fixture evidence only; it does not establish production recovery or RPO/RTO.

The local inspection found PowerShell 7.6.9, MongoDB Server `mongod` 8.0.4, and `mongosh` 2.4.0. MongoDB Database Tools `mongodump` and `mongorestore` **100.20.1** were downloaded from the official `fastdl.mongodb.org` URL into `%LOCALAPPDATA%\StudyConnect-MongoDB-DatabaseTools-100.20.1`. The ZIP SHA-256 matched the value in MongoDB’s official Download Center response: `5a1a8aa2c87ca0685ffdcad403601b110d495d44afe579473b8f75ec46621c80`. Both executable version commands reported `100.20.1`, Windows amd64. No system PATH, Server installation, service, or runtime environment was changed.

## Collection inventory

The experimental chat's model collections are:

| Collection | Purpose |
|---|---|
| `experimental_chat_conversations` | Direct and group conversation records and sequence/activity state |
| `experimental_chat_messages` | Timeline messages, replies, thread links, edits, tombstones and message attachment references |
| `experimental_chat_changes` | Durable mutation and recovery feed |
| `experimental_chat_reactions` | Message reactions |
| `experimental_chat_read_states` | Per-user read positions |
| `experimental_chat_attachments` | Private attachment lifecycle and scan metadata |

Private attachment bytes are stored in the `experimental_chat_files.files` and `experimental_chat_files.chunks` GridFS collections. The application uses the custom `experimental_chat_files` bucket. A whole-database dump must retain both collections. MongoDB documents GridFS as a pair of collections: metadata in `files` and binary chunks in `chunks` ([GridFS documentation](https://www.mongodb.com/docs/manual/core/gridfs/)).

Restoring a usable test database also requires the referenced StudyConnect identity/authorization records: `users`, `communities`, `communitygroups`, `communitymembers`, and `blocks`. These remain the existing application models; chat does not own or duplicate them.

## Prepared isolated test

`backend/tests/experimental-chat-backup.integration.test.ts` creates two independent, one-node disposable replica sets using the existing `mongod` binary passed in `MONGOD_TEST_BIN` (8.0.4 for this run), with separate temporary data directories. It covers direct/group conversations; timeline, reply, edited, and tombstoned messages; mutation cursors; reactions; read states; active and left memberships; synthetic image/PDF/TXT/WAV attachment metadata and bytes; a staged, uncommitted upload; 13 collections; and GridFS files/chunks. The source is quiesced before `mongodump`; the destination is checked empty and distinct before `mongorestore`. The dump retains collection metadata and index specifications.

**Native restore diagnostic (November 18, 2026):** A prior synchronous test wrapper had repeatedly timed out while native index restoration appeared to stop near the GridFS chunks unique index. The wrapper was instrumented and changed so normal backup and restore commands use asynchronous child processes, allowing MongoDB heartbeats, `$currentOp`, log collection, and process sampling to continue. Two earlier asynchronous native runs completed in 2,270 ms and 2,945 ms; a fresh rerun completed in 2,689 ms. Each exited 0, restored all 36 synthetic documents, and produced both GridFS chunks indexes (`_id_` and unique `files_id_1_n_1`) exactly as specified in the dump. The latest run's `mongorestore` process sample was 0.0625 CPU seconds and 66,187,264 bytes working set; `mongod` was 3.40625 CPU seconds and 382,201,856 bytes working set. MongoDB log events showed index builds registering, scanning, committing, and completing successfully. `$currentOp` snapshots did not capture an active index build during the short run. The async path showed no stall.

The test's deliberately synchronous `spawnSync` diagnostic mode reproduced a 30-second timeout twice (30,028 ms and 30,030 ms), with output stopping during index restoration and the chunks unique index absent from the partial destination. A synchronous child runner blocks the Node test event loop, so it also prevents live `$currentOp` and process sampling; those causes cannot be evaluated from that mode. This evidence points to an interaction with the synchronous test harness or its process/pipe lifecycle, but does not establish the low-level reason for the timeout. It does not show a native MongoDB index-build defect: asynchronous native restore succeeds repeatedly on the same server, tool version, and fixture. The historical chunks-index stall is therefore **not reproduced in the corrected asynchronous rehearsal**; no server or schema change was needed.

The fallback remains useful as a separately verified recovery option: `mongorestore --noIndexRestore` restored BSON data, then the test recreated indexes from that dump's `.metadata.json` definitions. The fallback compared all 13 collections (34 indexes) and documents with the source. Both native restore and fallback were run against distinct, fresh, disposable destinations. Native index restoration is **VERIFIED for this bounded local fixture with asynchronous process handling**; synchronous `spawnSync` diagnostics remain reproducibly unsuitable and must not be used by the rehearsal.

After restore, the test connects an isolated experimental backend router to the destination using synthetic JWTs and no dotenv configuration. It verified DM and group history access for authorized users; denied direct and group history plus attachment download for an unrelated/LEFT account; downloaded an authorized private GridFS attachment and matched its SHA-256; replayed an existing idempotency key without a duplicate; committed a new DM at sequence 4; replayed the new send without a duplicate; and read the resulting mutation recovery item. Raw state equality covers thread/reply references, edit revision, tombstone, reaction, read positions, sequence cursors, membership status, attachment metadata, and the staged uncommitted upload. Normal history correctly omitted the tombstone’s deleted content.

The test accepts `MONGODUMP_BIN` and `MONGORESTORE_BIN`, or resolves the tools from `PATH`. It accepts `MONGOD_TEST_BIN` and optional `MONGOD_TEST_VERSION` to use a specific local `mongod`; if set, the server is not downloaded. It skips with an explicit reason if either Database Tool is unavailable. No database is started while skipped.

## Safe local command

Use only the prepared test. Do not pass a runtime connection string or point the test at a real database. Run from `D:\ComStudy\backend` in a shell where the standard backend `.env` is excluded:

```powershell
$env:DOTENV_CONFIG_PATH = Join-Path (Get-Location) '.test-tmp/no-dotenv'
$env:STORAGE_MODE = 'LOCAL'
$env:B2_ENABLED = 'false'
$env:EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = 'false'
Remove-Item Env:EXPERIMENTAL_CHAT_CLAMD_PORT -ErrorAction SilentlyContinue
$env:MONGODUMP_BIN = 'C:\approved-local-tools\mongodump.exe'
$env:MONGORESTORE_BIN = 'C:\approved-local-tools\mongorestore.exe'
$env:MONGOD_TEST_BIN = 'C:\Program Files\MongoDB\Server\8.0\bin\mongod.exe'
$env:MONGOD_TEST_VERSION = '8.0.4'
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat-backup.integration.test.ts
```

The test obtains ephemeral loopback URIs from two separate `MongoMemoryReplSet` instances and asserts that the identities differ and the destination is empty before restore. It does not load or use `backend/.env`, existing MongoDB data directories, Stream, LiveKit, or ClamAV. It places source and destination fixture data plus the dump under a newly created `studyconnect-backup-rehearsal-*` temporary directory and removes only that verified directory after a run.

The prepared commands are a quiesced full-database logical dump and non-destructive restore. The test invokes them asynchronously with explicit executable paths and bounded timeouts; the following illustrates the native strategy:

```text
mongodump --uri <ephemeral-source-loopback-uri> --db studyconnect_experimental_chat_backup_fixture --out <owned-temp-dump-directory>
mongorestore --uri <ephemeral-destination-loopback-uri> --numParallelCollections=1 --numInsertionWorkersPerCollection=1 --nsInclude=studyconnect_experimental_chat_backup_fixture.* <owned-temp-dump-directory>
```

Writes stop before the dump. This is not a concurrent-write or point-in-time rehearsal. MongoDB documents `mongodump --oplog` as an oplog-backed consistency method; it must only be used with its documented full-replica-set requirements, and not combined with unsupported namespace filtering. This rehearsal deliberately does not use `--oplog` or namespace filters during dumping. To exercise the fallback, add `--noIndexRestore` to the restore command and rebuild indexes from metadata as the test does. See MongoDB's [`mongodump` documentation](https://www.mongodb.com/docs/database-tools/mongodump/), [backup examples](https://www.mongodb.com/docs/database-tools/mongodump/mongodump-examples/), and [`mongorestore` documentation](https://www.mongodb.com/docs/database-tools/mongorestore/).

The restore command deliberately omits `--drop`. A non-empty destination fails the fixture's precondition rather than being cleared. MongoDB notes that `mongorestore --drop` drops target collections before restoring; it is not appropriate for this rehearsal ([restore options](https://www.mongodb.com/docs/database-tools/mongorestore/)).

## Measurements and failure handling

Latest comparison (synthetic fixture only): 2 conversations; 4 pre-existing messages; 5 attachment metadata records (4 attached, 1 staged); 4 GridFS files and 4 chunks; 13 collections; 34 indexes; 46,072-byte dump. Latest native run: 183 ms backup, 2,689 ms restore, 1,155 ms until restored API checks completed, 11,704 ms total. Latest fallback run: 164 ms backup, 534 ms data restore, 1,082 ms until restored API checks completed, 11,981 ms total. The asynchronous native restore itself took longer than the data-only fallback because it built indexes during restore; overall wall time is close and fixture-level only. Previous successful async native runs took 2,270 and 2,945 ms. Values are local Windows measurements, not a production benchmark or recovery objective.

The suite safely fails on a missing tool, a non-empty destination, a non-loopback URI, or source/destination identity mismatch. It asserts that restored collections/documents/index definitions match, and verifies each GridFS file length and SHA-256. Corrupt-artifact and missing-GridFS negative cases are not exhaustively fault-injected. Native strategy restored 13 collections and 34 index specs; fallback independently did the same. Every attempt removed only its owned temporary fixture directory. No pre-existing MongoDB data directory was changed. The synchronous diagnostic timeout remains a harness limitation; all normal rehearsal subprocesses are asynchronous and bounded.

## Backup confidentiality and operational gaps

Logical dumps contain message text, identity/authorization records, and private attachment bytes. Real backups need access controls, encryption at rest and in transit, retention/deletion rules, integrity monitoring, and a documented recovery owner. Dump contents and connection strings must not be committed to Git or included in diagnostic output.

The disposable replica-set rehearsal will not establish production backup frequency, point-in-time recovery, RPO/RTO, encryption/key recovery, off-site durability, Atlas snapshot procedures, or multi-instance failover. Those require an approved operational design and separately authorized environment.
