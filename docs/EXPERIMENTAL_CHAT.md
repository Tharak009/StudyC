# Experimental Chat

The experimental page supports text, images, documents, and short voice notes in direct conversations and eligible community discussion groups. It also supports quoted replies, flat threads, edits, tombstone deletion, emoji reactions, read positions, and typing.

## Enable for local testing

Set these values in the **backend** environment. Replace the ID placeholder with the MongoDB user ID of an existing test account. Multiple IDs can be comma-separated.

```dotenv
EXPERIMENTAL_CHAT_ENABLED=true
EXPERIMENTAL_CHAT_ACCOUNT_IDS=<test-account-object-id>
```

Use the backend's `development` or `test` environment and configure a strong, private `JWT_ACCESS_SECRET` through the normal backend setup. The experiment refuses to enable with the built-in development access signing secret. Changing that signing secret invalidates existing access JWTs, so sign in again if needed. The default for the experiment is off. Production, an empty or malformed allowlist, and any flag value other than `true` leave access disabled.

Restart the Node backend after configuration changes. Sign in as the test account and open `/experimental/chat` directly. The existing frontend Vite proxy handles the same `/api` and `/socket.io` transport paths. An eligible account should see **Enabled** and **Connected**. An authenticated account outside the allowlist gets **Unavailable**. There is no navigation entry.

## Access and shutdown

- `GET /api/experimental-chat/v1/capabilities` uses the existing HTTP authentication and API limiter. Its capability payload is `{ "enabled": true | false }` and is not cacheable.
- The `/experimental-chat` namespace uses access JWTs and checks the current user, password-change time, and experiment eligibility. It disconnects at JWT expiry and rechecks account and gate state every 15 seconds. This cadence is approximate and depends on database response time. The frontend rechecks access after a server disconnect and uses the existing HTTP token refresh flow when the JWT has expired.
- The diagnostic client closes its socket and removes listeners on logout, account switch, or page exit. Logging out revokes the refresh session through the existing app flow. A copied access JWT is still valid until expiry unless the account or password has since been revoked.
- To disable the experiment or change the allowlist, update the backend environment and restart the Node process. The restart drops existing sockets, including ordinary sockets, which can reconnect normally. New experimental connections are refused under the new configuration. There is no live environment reload.
- Community discovery requires current active or muted membership, including for publicly discoverable communities. Global roles do not bypass the membership requirement. Muted members can read but cannot post or moderate. Inactive memberships, archived or deleted communities and groups, and announcements are excluded from the pilot.

## Community workspace

From `/experimental/chat`, select **Communities**, a community, and a discussion group. The page checks access before showing details and opens the group's experimental conversation. Opening a group does not join the community or provision a Stream channel.

| Endpoint under `/api/experimental-chat/v1` | Response |
| --- | --- |
| `GET /communities` | Community ID, name, category, visibility, membership role, and permissions. |
| `GET /communities/:communityId/groups` | Group ID, name, description, and type. |
| `GET /communities/:communityId/groups/:groupId/access` | Current membership role and separate read, future posting, and moderation permissions. |
| `POST /communities/:communityId/groups/:groupId/conversation` | Open or initialize the single experimental conversation for the group. |

The list endpoints accept `limit` (1–50, default 25) and an optional `after` ObjectId cursor. Use the returned `nextCursor` until it is null. Ineligible or unauthorized requests receive a generic 403, and invalid input receives 422. The API uses the existing rate limiter.

The experimental socket accepts `group:subscribe` and `group:unsubscribe` with `{ communityId, groupId }` for navigation and permission updates. The existing 15-second session check sends `group:access-changed` to that socket when permissions change or access is lost. Message subscriptions use the existing `conversation:subscribe` and `conversation:unsubscribe` events separately. The server derives a group conversation room and reauthorizes each recipient before sending a content-free `conversation:changed` hint. Group activity does not generate direct inbox hints. Switching groups or disconnecting clears the subscriptions.

### Group messaging

Use two active, allowlisted accounts with active memberships in the same discussion group. Open the group in separate browser profiles. Press **Enter** to send and **Shift+Enter** for a new line. A muted member can open and read the history, with no composer. The existing message history, change feed and send endpoints under `/api/experimental-chat/v1/conversations/:conversationId` select authorization by the stored conversation type. Group history includes a safe sender projection with ID, display name and avatar when available. The inbox endpoint still lists direct conversations only.

The existing conversations collection supports `GROUP` with the authoritative community and group IDs and a partial unique index on `groupId`. Both conversation types share the same message collection, sequence and retry indexes, transaction, and append-only recovery feed. A replica set or transaction-capable sharded cluster and permission to create the additive index are required. The app does not drop indexes or migrate messages.

Before each new group write, the server rechecks account, lifecycle, membership and posting permissions, then loads the current persisted community policy and invokes the existing academic classifier. Missing or disabled policy permits ordinary sends. Valid `ALLOW` and `WARN_ALLOW` decisions both save normally. A `BLOCK` decision prevents the message from committing or generating a notification. An explicitly enabled but invalid or incomplete policy returns `ACADEMIC_POLICY_UNAVAILABLE` and leaves the draft in place. An exact retry of an already committed message rechecks posting access and returns its original ID and current canonical state. It creates no message or duplicate hint.

Authorization and policy are checked at the start and near commit for every new write attempt. The final checks read current state outside the message transaction's snapshot. A failed final check rolls back the message, attachment claim, sequence, and change record. Conversation initialization likewise rechecks membership, blocks or lifecycle state before committing the new row. The final checks and MongoDB commit are separate operations. Changes that occur after their relevant final reads can still race with commit. The system does not retroactively cancel an already committed message. Every subsequent protected request and hint rechecks access. Subscription revocation remains periodic.

## Direct Messages

In **Experimental Chat → Direct Messages**, enter the peer's existing StudyConnect user ObjectId. Both users must be active and allowlisted. For a local test, sign in with the two accounts in separate browser profiles. The conversation list shows the peer's name, avatar when available, preview, and activity time. Text messages accept up to 2,000 characters and cannot be empty after trimming. The composer preserves a failed draft and retries with the same UUID. **Saved** means the database acknowledged the commit. **Read** means the DM peer recorded a read position at or beyond the message.

### MongoDB

Writes require a replica set or a transaction-capable sharded cluster, including a writable primary and permission to create indexes on the experimental collections. A standalone MongoDB process cannot perform these writes. Use a separate development replica-set instance or a test database on a transaction-capable deployment and configure the existing backend `MONGODB_URI` explicitly. A local replica-set URI can have the form `mongodb://127.0.0.1:<port>/<test-db>?replicaSet=<test-set>`. Keep existing database files and configuration intact when preparing a separate test instance. Restart the backend after changing its connection configuration. The inbox reports `writesAvailable: false` when transaction capability cannot be confirmed. The write endpoint still handles permissions, topology changes, and transaction failures independently of that status.

- `experimental_chat_conversations` has a unique direct participant pair key and a participant/activity/ID index for inbox pagination.
- `experimental_chat_messages` retains the unique indexes on conversation/sender/client UUID and conversation/sequence and adds a conversation/thread/sequence index. New message fields hold reply and thread references, the thread reply count, edit and deletion metadata, and an internal send fingerprint.
- `experimental_chat_changes` has a unique conversation/change-sequence index. It records entity references and revisions for creates, thread changes, edits, deletions, reactions, and read updates. It holds no historical message text. The pilot retains the feed without automatic expiry.
- `experimental_chat_reactions` has a unique message/user/emoji index. `experimental_chat_read_states` has a unique conversation/user index.
- The first authorized write initializes the indexes. The message or other entity mutation, sequence allocation, recovery record, and relevant preview commit together with majority write concern. Transaction failures leave no committed change. An exact retry returns the original message ID and current canonical representation. Different text or references with the same key return `IDEMPOTENCY_CONFLICT`.

### Direct API and socket

| Endpoint under `/api/experimental-chat/v1/conversations` | Purpose |
| --- | --- |
| `POST /direct` | Get or create a pair from `{ peerUserId }`. |
| `GET /` | List accessible conversations and report write availability. |
| `GET /:conversationId` | Get one authorized summary. |
| `GET /:conversationId/messages` | Load recent or older history with a conversation-specific cursor. |
| `GET /:conversationId/changes` | Fetch the next bounded mutation page, with the current authorized state of affected messages. |
| `POST /:conversationId/messages` | HTTP fallback using the same send service and `{ clientMessageId, text?, attachmentIds?, replyToMessageId?, threadRootId? }`. Include text or at least one attachment. |
| `GET /:conversationId/messages/:messageId` | Retrieve one authorized canonical message, including an original outside the loaded page. |
| `GET /:conversationId/messages/:messageId/thread` | Load the root and a bounded page of ordered thread replies. |
| `PATCH /:conversationId/messages/:messageId` | Edit your own text with `{ text, expectedRevision }`. |
| `DELETE /:conversationId/messages/:messageId` | Tombstone an eligible message. Repeated authorized deletion is idempotent. |
| `PUT /:conversationId/messages/:messageId/reaction` | Set your own reaction with `{ emoji, active }`. |
| `PUT /:conversationId/read` | Advance the caller's read position to `{ messageId }`. |

Lists accept `cursor` and `limit` (1–50). Main history returns a `mutationCursor` (`mut.<conversationId>.<changeSeq>`) with the snapshot. Conversations created before Phase 6 start at mutation sequence zero and keep existing messages and creation sequences. The former `syncCursor` and creation-ordered `/changes` response remain available to older clients. That legacy path recovers main-timeline creations only. Versioned recovery advances even across another group member's private read event. Cursor gaps and out-of-range mutation cursors return `CHAT_RESYNC_REQUIRED` so the client rebuilds from a fresh snapshot. It pulls on reconnect, on content-free hints, on window focus, and every five seconds while the conversation is open. It merges by canonical ID and revision so a stale response cannot restore tombstoned text.

On the experimental namespace, `conversation:subscribe` and `conversation:unsubscribe` take `{ conversationId }`. `message:send` takes the same message fields as HTTP plus `conversationId` and acknowledges the committed message. Files travel over authenticated multipart HTTP. Socket messages carry only the file reference IDs on send and safe metadata in the acknowledgement. `conversation:changed` carries only the conversation ID and committed mutation sequence. Other online DM participants can receive `inbox:changed` with no payload. `conversation:accessRevoked` closes access to the selected conversation. The server rechecks participants, accounts, eligibility, and blocks on protected operations and before notifying sockets. The periodic session check removes revoked subscriptions. Authorization and policy are read separately from the experimental write transaction, so a change to a block, policy, membership, or account can race with an already authorized operation.

### Message behavior

- **Reply** creates a quote on the timeline or within the current thread. A thread root is a main-timeline message. Thread replies can quote the root or another reply in the same thread. All thread replies stay at one nesting level and appear only in the thread. Counts include tombstoned reply positions. A deleted root keeps the thread accessible to authorized members. Timeline and thread drafts stay separate when switching.
- Authors can edit while they have posting permission. Group edits use the current persisted academic policy. A block leaves the saved revision unchanged. `CHAT_REVISION_CONFLICT` preserves the proposed text and lets the student choose whether to apply it against the latest revision.
- Authors with read access can delete their own messages. Only an active moderator or owner of that community can delete another member's group message. Deleted text is cleared, while the ID, order, and thread references remain. Edits and reactions to a tombstone are rejected.
- Reactions require posting permission. The six supported emoji are 👍 ❤️ 😂 🎉 😮 🙏. Responses include counts and whether the current viewer reacted.
- The browser advances the read position when an incoming main-timeline message is at least half visible for 700 ms in a focused tab. Threads do not advance that position. DMs expose the peer's read position to the sender. Group members see only their own read marker; there is no per-member public receipt list. Read positions describe the timeline position, independent of any later edit.
- `typing:start` and `typing:stop` accept `{ conversationId }` for the selected subscription. The browser emits them for the main composer. The server checks current posting access for the sender and read access for subscribed recipients, rate-limits updates, and emits `typing:changed` with the sender ID and expiry. The indicator expires after four seconds and is cleared on switch or disconnect. Updates are best effort and process-local, with no persistence or cross-instance adapter.

## Private attachments and voice notes

In any eligible conversation or thread, choose **Attach images**, **Attach documents**, or **Record voice note**. The composer shows the file before sending, stages it with progress, and lets you cancel or retry. Send becomes available after every selected file has been staged. A failed message send retains the staged files and original retry ID. A file that expired while the draft was open can be staged again from the original selection. The UI keeps timeline and thread attachments in separate drafts and aborts uploads when the workspace unmounts or access is revoked. Browser-only drafts are cleared on account switch or reload.

| Format | Limit and presentation |
| --- | --- |
| JPEG, PNG, WebP | Up to 8 MiB per file and 16 million pixels, with neither side above 8,192 pixels. Thumbnails load when visible. Opening the large viewer makes a fresh authorized request. |
| PDF, UTF-8 TXT | Up to 8 MiB per file. Download as files. Office archives, SVG, HTML, and executable formats are outside the pilot allowlist. |
| Recorded voice | Up to 60 seconds. The browser selects a supported MediaRecorder format, decodes it locally, and encodes 16 kHz mono 16-bit PCM WAV. The server checks the canonical WAV header and duration from its sample bytes. Recording requires a supported browser in a secure context, such as localhost or HTTPS. |

Messages accept at most four files. Each eligible account can have eight staged or in-progress files across conversations. The upload endpoints share a per-account limit of 16 upload or cancel requests per 15 minutes, with four concurrent multipart uploads per server process. One upload contains exactly one file. Filename, extension, declared media type, and bounded format structure are checked server-side. These checks do not provide malware scanning or full image/PDF decoding. PDFs and text files are never embedded as documents in the chat. Image thumbnails currently fetch the full validated image and size it in the browser.

| Endpoint under `/api/experimental-chat/v1/conversations/:conversationId` | Purpose |
| --- | --- |
| `PUT /attachments/:uploadId` | Stage one multipart `file` with a client-generated UUID. An exact repeat returns the same ready reference. |
| `DELETE /attachments/:uploadId` | Cancel your staged upload. Repeating cancellation is safe. Committed files follow message deletion. |
| `GET /attachments/:attachmentId/download` | Fetch committed bytes for preview, playback, or download after checking current read access. |

Upload requires current posting permission. The service checks both DM participants and blocks, or current group membership. Muted group members can fetch committed attachments belonging to messages they can read. Staged files are single-use and can only be claimed by the uploader in the same conversation. Attachment references are immutable after sending. Authors can add, edit, or remove a caption while the original files remain linked. Quote previews expose no file links. Opening the original message uses its authorized attachment list.

The metadata collection `experimental_chat_attachments` has unique indexes on conversation/uploader/upload ID, storage key, and occupied per-uploader slots. It also indexes expiry and linked messages. Private bytes use the existing GridFS provider in `experimental_chat_files.files` and `experimental_chat_files.chunks`. The backend generates opaque storage identifiers and streams bytes through the authenticated API. The public `/uploads` handlers use different storage namespaces. No storage URLs or signed links are issued. Each new fetch checks authorization again. In-flight responses and copies a participant already obtained remain outside revocation.

Files transition from `UPLOADING` to `READY`, then to `ATTACHED` when the message transaction commits. The claim, immutable safe message metadata, and durable change record commit together. A rolled-back message leaves its file ready for retry. Binary upload itself is outside that transaction. Interrupted uploads are reclaimable after 15 minutes. Ready drafts expire after one hour. Cancellation, storage failure, or message deletion schedules physical removal, with a two-minute grace period when an upload may still be winding down. Once per minute an enabled pilot server sweeps a bounded batch of expired or retired metadata records and deletes only the recorded private file and chunks. Failed cleanup retries later. Purged metadata ages out after 24 hours. Storage attached to retained messages stays with that history. Attachments belonging to archived or inaccessible conversations remain behind the same access checks.

Deleting the message immediately removes its attachment metadata from user responses and denies new downloads, ahead of physical cleanup. The recovery feed returns the canonical attachment references for current messages and empty attachments for tombstones. Attachments are covered by the same message ordering and retry fingerprint as the text and reply references.

**Academic moderation checks the caption only.** A valid enabled policy continues to block prohibited captions. A message with files and no caption follows the existing empty-text result and is allowed. An invalid enabled policy remains unavailable. The classifier does not inspect pixels, documents, filenames, or recorded speech.

## Phase 8 security boundaries

Use the existing development/test gate, account allowlist, and transaction-capable MongoDB. The MongoDB service account needs access to the experimental collections and the private GridFS bucket. Resource storage mode and provider credentials are independent of experimental attachment storage.

### Validation and malware scanning

- PNG validation checks chunk order and CRCs and streams decompression against the declared scanline size. It allows at most 64 MiB of expanded scanlines and discards the decoded bytes. JPEG validation checks frame and scan boundaries through the final marker. WebP checks RIFF chunks, padding, supported still-image headers, and canvas consistency. The existing image dimension limits remain in force. PDF requires a plausible cross-reference table or stream at the offset declared by its final trailer. Documents are download-only. These are bounded format checks and are not full image or PDF decoding.
- The scanner interface receives bytes streamed from private GridFS with a byte bound and a 15-second deadline. An adapter must consume the whole stream for a clean verdict, respect cancellation, avoid logging file contents, and keep processing local. An adapter is responsible for bounding its own memory and process usage. Multipart ingress still buffers up to four requests, capped at 8 MiB per file.
- `EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN=false` is the default development preset. Files staged without a scanner are recorded as `SKIPPED`. A configured scanner uses `PENDING_SCAN`, `CLEAN`, `INFECTED`, or `SCAN_FAILED`. Failed and infected files stay private and go to cleanup. They cannot be claimed or downloaded in either mode.
- `EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN=false` is the default. With no `EXPERIMENTAL_CHAT_CLAMD_PORT`, new attachments retain the existing `SKIPPED` behavior. A configured loopback scanner is used for new uploads even when required mode is false, so scanner downtime rejects new uploads. Required mode additionally restricts claims and downloads (including legacy attachments) to `CLEAN`. Mock protocol tests and isolated Windows ClamAV 1.5.4 real-daemon checks passed, including a harmless synthetic custom-signature detection through the actual GridFS upload pipeline and infected-file rejection. EICAR remains unverified and was not retried. Mandatory scanning remains disabled for the normal pilot. [ClamAV setup and verification](EXPERIMENTAL_CHAT_CLAMAV.md)
- Academic policy still applies only to group-message text, including edits and captions on any supported file type. With a usable policy, attachment-only messages follow the existing empty-text allowance. Requiring a caption would be a product-policy change and still would not evaluate the attachment itself.

### Authorization, transfers, and concurrency

| Operation | Current authorization boundary |
| --- | --- |
| Discovery, history, single messages, replies, threads, and recovery | Authenticated active tester. Group reads require current membership and an available conversation/group. DM reads require both eligible participants and no block. |
| Sends, edits, reactions, and uploads | Current posting access. Edits also require authorship and the expected revision. |
| Deletion | Author, or an active owner/moderator of the same group. The final transaction check verifies the relevant authority again. |
| Read positions and canceling a staged file | Current read access. Cancellation is limited to the uploader's staging key. |
| Subscriptions and typing | Verified access JWT, current account and conversation access, and server-derived rooms. Typing requires posting access. Hints contain no file bytes. |
| Downloads | Current read access, attached and permitted scan state, and a live linked message. Access and attachment state are checked again after opening private storage. |

The API and Socket.IO share a per-account budget of 60 conversation write attempts per minute in each server process. Authenticated reads have a 150-per-minute budget. Socket setup allows four simultaneous connections and 30 handshake attempts per account per minute. Existing event validation, subscription bounds, and socket-level burst limits stay in effect. Upload and cancellation retain their 16-per-15-minute account budget. The four-slot upload cap holds through storage and scanning, even when a client disconnects during work. Downloads retain a 45-per-minute account budget and cap concurrent transfers at six per account and 16 globally per process. These limits assume a small single-process pilot and are not shared between server instances.

The cleanup worker leases at most 32 eligible records per sweep and stops taking work once its time budget is reached. GridFS operations have deadlines. A live linked message defers physical deletion even if a metadata row is marked for cleanup. Message tombstones clear attachment references in recovery, and the browser ignores stale updates that would restore a deleted message. When access is revoked, the browser clears the conversation's history, thread, and original-message query caches. Already-started downloads and local copies stay outside revocation.

### Resource authorization decision

The approved Option A policy is implemented in the resource service. Only the platform-wide Academic Vault, or an existing community explicitly bound through `ACADEMIC_VAULT_COMMUNITY_ID` and validated as the designated active public Vault, allows eligible authenticated non-member contributions. Ordinary named public, private, and invite-only communities require current `ACTIVE` or `MUTED` membership for contribution; restricted or inactive memberships are denied. Public resource visibility remains separately readable as documented, while `COMMUNITY` resources require membership. Multipart initiation checks the destination and membership, and completion rechecks the current account, destination, and membership after storage finalization; if that check fails, the staged object is removed and the session is aborted. A small race remains between the final authorization read and resource persistence. See [the resource policy](resource-sharing.md) and [implementation](../backend/src/services/resource.service.ts).

### Voice checklist

| Environment | Phase 8 verification |
| --- | --- |
| Windows Chrome and Edge, headless with fake microphone | Start/stop, WebM/Opus capture, WAV conversion, play/pause, track cleanup and acceptance by the backend WAV validator passed on localhost. |
| Windows Firefox, desktop Safari, Android Chrome, iOS Safari, and physical microphones | Device verification pending. |
| Automated application tests | Permission denial, unsupported formats, late microphone permissions, background capture cleanup, upload cancellation, account switching, and attachment recovery. |

Record in foreground, deny microphone permission once, then grant it. Stop manually and at the 60-second cap. Play and pause the pending note. Switch apps or tabs and verify the mic indicator goes off and the note stays unsent. Try capture interruption, cancel a staged upload, reconnect, and play a previously sent note. Verify browser track cleanup after account switching. Use localhost or HTTPS and test unsupported formats explicitly.

See the [Phase 9 reliability report](EXPERIMENTAL_CHAT_RELIABILITY.md) for recovery behavior, local benchmarks, and the multi-instance test plan.
