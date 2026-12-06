# Experimental Chat Synthetic Migration Rehearsal

**Status:** Synthetic mapping/import and local handoff rehearsal executed. This is not a live Stream export, import, or provider cutover.

## Isolation and source assumptions

The rehearsal in `backend/tests/experimental-chat-migration.integration.test.ts` uses two distinct disposable, loopback MongoDB replica sets: a synthetic source fixture database and a separate experimental destination. It also uses synthetic StudyConnect users, one synthetic private community, and local private GridFS in the destination. It does not read application MongoDB configuration, load Stream credentials, instantiate the Stream client, call a hosted provider, or change application routing. The test process sets a nonexistent `DOTENV_CONFIG_PATH`, disables mandatory scanning, and leaves ClamAV unconfigured. The synthetic text attachment is recorded with the existing optional-scanner `SKIPPED` state; the rehearsal does not claim it is malware-clean.

The source fixture is explicitly an approximation shaped from the fields in Stream's documented import contract and the repository's current deterministic ID mapping. It is not a captured v2 export. Stream documents export as an asynchronous, authenticated operation whose result contains JSONL; that documentation does not prove that every import field below appears in a real export. A future separately authorized test-app export must establish the actual payload and retention behavior. See [Stream export documentation](https://getstream.io/chat/docs/node/exporting-channels/) and [Stream import format](https://getstream.io/chat/docs/node/import/).

## Synthetic mapping findings

| Source information | Experimental mapping | Result and caveat |
|---|---|---|
| Conversation identity | Deterministic SHA-256-derived ObjectId in test-only mapping records | Stable in this rehearsal; no production mapping format is approved. |
| DM participants | Existing `studyconnect_` user mapping; sorted ObjectIds and canonical `pairKey` | Supported when both current StudyConnect users resolve. Missing/deleted users are quarantined; no identity is invented. |
| Community group | Existing community and group ObjectIds, with current membership checked on read | Supported only when the destination group exists and current authorization passes. Historical membership alone grants no access. |
| Message identity/order | Deterministic destination ObjectId, stable sequence, sender-scoped migration idempotency key | Duplicate source row was prevented. A production importer still needs durable bounded checkpoints and a formal source manifest. |
| Timestamp/edit | Source creation time retained; a differing update time maps to revision 2 / `editedAt` | Transformed mapping. Real export timestamp semantics still need verification. |
| Replies/threads | Quoted parent maps to `replyToMessageId`; thread parent maps to `threadRootId` | One-level destination threads only. Nested source threads require explicit quarantine/transform rules. |
| Deleted content | Empty-text tombstone with `deletedAt` and stable message identity | No resurrection in synthetic history. Source deletion semantics require live-export evidence. |
| Reactions/read position | Supported reaction normalization and sequence-based read state | Unsupported reactions are reported, not silently mapped. Export availability of read state is unverified. |
| Attachments | Re-copied synthetic bytes to private experimental GridFS; SHA-256 compared | One TXT attachment matched. Missing bytes, unsupported formats, or scanner-policy failure must quarantine the message/asset; no real Stream-hosted file was copied. |
| Unknown custom fields | Recorded as unsupported in the synthetic reconciliation summary | No generic custom-field preservation exists in experimental messages. |

The model supports direct and group conversations, ordered messages, revision/tombstone fields, one-level reply/thread references, reactions, read positions, durable mutation changes, and immutable embedded attachment references. It does not preserve arbitrary Stream custom fields, provider moderation state, polls, forwards, GIF semantics, provider-specific delivery/read markers, or unknown attachment metadata in a lossless way. These are not silently treated as migrated.

## Rehearsal results

One disposable replica set held the synthetic source export approximation, and a separate empty replica set held the imported experimental documents and private GridFS bytes. This was not a second live Stream database. The fixture covered two conversations (one DM, one group), four unique messages, one tombstone, one edit, one reply/thread, one reaction, one read state, one supported private TXT attachment, one duplicate source message, one missing-user record, and one unknown custom field.

Observed assertions: both destination conversations and all four unique messages were present; the duplicate row was skipped; the tombstone remained a tombstone; thread and mutation recovery endpoints returned the imported state; reaction and read-state records existed; the private GridFS bytes matched their source SHA-256; an authorized DM participant downloaded the attachment and an unrelated account received 403; an active group member read group history and a departed member received 403.

The test-only ownership record allowed one writer at a time. An invalid handoff left `STREAM` as owner; a validated handoff moved ownership to `EXPERIMENTAL`; a post-handoff experimental message committed at the next sequence; that destination-only message was added to the synthetic source transcript before rollback returned ownership to `STREAM`. This is a test-only compare-and-set model, not application provider routing or an operational ownership service. No dual write was performed.

The expanded test-only failure harness validates a saved checkpoint after a committed batch and retries the batch without duplicating destination records. The interruption is simulated after commit; it is not an OS process kill at an arbitrary database instruction. The partial GridFS case creates only a synthetic orphan chunk and removes it; it does not induce a real storage-device outage. These tests still do not prove a production importer: cross-provider reaction/read semantics, complete community mapping, source-side write-freeze guarantees, and real rollback reconciliation remain future live-provider rehearsal requirements. A full rollback is only safe after every experimental-only write is reconciled to a source representation; if that cannot be proven, disable writes and retain destination history under restricted read-only access rather than transfer write ownership.

## Test command

Run from `backend` with a no-dotenv process configuration, the repository's installed MongoDB test binary, mandatory scanning disabled, and no ClamAV port configured:

```powershell
$env:DOTENV_CONFIG_PATH = Join-Path (Get-Location) '.test-tmp/no-dotenv'
$env:EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = 'false'
$env:EXPERIMENTAL_CHAT_CLAMD_PORT = ''
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat-migration.integration.test.ts
```

The expanded migration rehearsal includes committed-batch interruption, checkpoint resume, repeated batch import, duplicate and conflicting IDs, missing attachment bytes, synthetic partial GridFS cleanup, unsupported attachment/reaction reporting, invalid parent reference, and rollback reconciliation failure. On rollback failure, the test-only owner disables writes and preserves the experimental transcript read-only instead of returning ownership to Stream.

The final focused regression command included the migration rehearsal, two-instance test, direct messaging, group messaging, attachment-file validation, the synthetic historical attachment audit, and shared rate-limit tests. It passed **7 test files / 51 tests**. A separate opt-in sustained mixed-workload test passed **1/1** (59 operations over 67.0 seconds). Backend and frontend production builds, targeted ESLint, and repository whitespace check are recorded in the final report. The initial sandboxed attempt failed before test assertions because the sandbox denied binding a loopback MongoDB port (`connect EACCES`); the authorized retry outside that restriction passed. No backup artifact, external service, normal `.env`, or pilot data was used.

## Requirements before any real migration trial

1. Separately authorize a dedicated Stream test app/export and a specifically identified disposable destination database.
2. Capture and validate the actual export JSONL schema, deletion/tombstone semantics, membership/read-state availability, attachment URL lifetime, and export retention. Do not infer it from import documentation.
3. Approve explicit mappings and quarantine policy for deleted users, unsupported custom fields, nested threads, unsupported reactions, missing files, and scanner-ineligible historical files.
4. Implement a reviewed production-disabled importer with durable checkpoints, batch transaction boundaries, import manifest/checksums, idempotent retries, and source/destination reconciliation.
5. Define current membership and DM block checks as authoritative after import; historical participants cannot override current access policy.
6. Approve a per-conversation single-writer ownership mechanism, high-water mark/write freeze, operational monitoring, cutover, and rollback owner. Do not dual-write.
7. Rehearse rollback with experimental-only messages and preserve them read-only if reverse reconciliation is incomplete.

Stream remains the primary provider. Experimental chat remains gated and is not approved as primary, expanded pilot, or production replacement by this synthetic rehearsal.
