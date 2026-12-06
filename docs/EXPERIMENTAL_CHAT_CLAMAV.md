# ClamAV for experimental chat

## Architecture and safeguards

The backend can stream a staged private GridFS attachment to a locally configured ClamAV daemon. TCP connects only to the IPv4 loopback address `127.0.0.1`. There is no scanner credential, hostname, or frontend setting. The adapter sends the NUL-terminated `INSTREAM` command, length-prefixed chunks, and a zero-length terminator. It requires a complete reply and accepts a clean verdict only after the whole stream is sent. The application independently checks the byte count read from GridFS. Each scan has a 15-second deadline, an 8 MiB input cap, a 1 KiB reply cap, and a two-scan process-wide cap for the configured adapter. Excess demand returns a retryable upload error without queuing or retrying internally. [ClamD protocol](https://docs.clamav.net/manual/Usage/ClamdProtocol.html)

Uploads establish identity, pilot eligibility, and current posting authority before staging. Upload validation is independent of malware scanning. Private metadata begins as `PENDING_SCAN`, then moves to `READY/CLEAN` after the verdict and a fresh authorization check. Infected results return 422 and move to `PURGE/INFECTED`. Scanner errors return 503 and move to `PURGE/SCAN_FAILED`. Existing cleanup retires the bytes, and an expired `UPLOADING` lease makes interrupted staging eligible for cleanup after restart. User cancellation moves the row to `PURGE` and signals the active upload in the current process. A successful retry of an already staged clean upload can reuse its metadata. After failure or cancellation the client uses a new upload ID. Authorization, expiry, and state still participate in the atomic claim and the download checks. Already-started downloads and copies received earlier cannot be recalled.

With `EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN=true`, only `CLEAN` attachments can be claimed or downloaded. Files marked `SKIPPED` or missing a verdict become inaccessible even if linked to an existing message. They remain stored. Agree on a separately authorized review or backfill plan before changing a pilot with existing attachments. Once scanning is configured it runs on new uploads even when required mode is off, and failures still reject those uploads. A blank port with required mode off preserves the existing `SKIPPED` behavior.

## Authorized Windows setup

1. Obtain approval to use a supported, patched Windows ClamAV release from the [official distribution](https://www.clamav.net/downloads). Use the package's Windows examples to create separate development copies of `freshclam.conf` and `clamd.conf`. Remove the sample `Example` directive and point both files to the same dedicated signature directory. The updater needs write access, and the least-privileged daemon account needs read access to signatures plus access to its own temporary directory. Run the daemon on the same host as Node. Do not expose or forward its socket. Local processes can access unauthenticated loopback TCP, so the host and its users must be trusted. [ClamAV configuration](https://docs.clamav.net/manual/Usage/Configuration.html)
2. Configure the isolated daemon using the following settings in addition to its signature directory. Confirm the installed release accepts them before use. Keep scan size limits bounded. The alert settings reject encrypted containers and report supported size or recursion limit hits as detections. [Windows clamd sample](https://github.com/Cisco-Talos/clamav/blob/main/win32/conf_examples/clamd.conf.sample)

   ```text
   Foreground yes
   TCPAddr 127.0.0.1
   TCPSocket 3310
   StreamMaxLength 8M
   MaxFileSize 8M
   MaxScanSize 32M
   AlertExceedsMax yes
   AlertEncrypted yes
   EnableVersionCommand yes
   ```

3. From the approved ClamAV installation directory, run the following commands in separate PowerShell steps. Start the foreground daemon only after signature download succeeds. Check the daemon's startup output for a loaded database, and use `Get-NetTCPConnection -State Listen -LocalPort 3310` to confirm that it binds to `127.0.0.1`. Arrange signature updates and confirm the daemon reloads them. [Signature maintenance](https://docs.clamav.net/manual/Usage/SignatureManagement.html)

   ```powershell
   .\freshclam.exe --config-file="C:\path\to\freshclam.conf"
   .\clamd.exe --config-file="C:\path\to\clamd.conf"
   ```

4. In the backend's controlled development environment, set `EXPERIMENTAL_CHAT_CLAMD_PORT=3310` and keep `EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN=false` for the initial verification. Restart the isolated backend. With an authenticated, allowlisted platform admin, call `GET /api/experimental-chat/v1/scanner/health`. Expect configured, reachable, responsive, and a reported signature database. The two-second probe uses `PING` and `VERSION`. The reported database status does not prove freshness. Review updater logs separately. The endpoint returns a safe last error category and scan duration without raw daemon replies or file data.
5. Stage a harmless text file under isolated pilot accounts, verify the stored `CLEAN` verdict, attach it, and download it as an authorized participant. Exercise the rejection path with a standard harmless antivirus test fixture only after separate approval. Stop the isolated daemon and verify that new uploads fail while the daemon is unavailable. Recheck authorization, previously unscanned files, and clean downloads with required mode enabled only in an expressly approved isolated test.
6. For an outage after activation, keep the requirement enabled to preserve the clean-only boundary and restore the daemon. The stricter rollback is to disable the experiment while investigating. Disabling the scan requirement would restore access to legacy unscanned attachments and requires a separate policy decision. Existing files are never automatically rescanned by this integration.

The daemon's verdict depends on its configuration, supported parsers, signatures, and updates. Signatures do not detect every threat. The real daemon was verified locally in a disposable test session as recorded below. Mandatory scanning remains disabled in the normal runtime.

## Approved Windows verification attempt

PowerShell 7.6.9 was used. The official ClamAV 1.5.4 Windows x64 ZIP, detached signature, and Cisco Talos public key were downloaded to the dedicated user-profile folder `%LOCALAPPDATA%\StudyConnect-ClamAV-1.5.4`. Both published SHA-256 checks passed before the signature check. The ZIP hash was `0d9e0228b2674137ea1a2853566c98a0278ad52ab2582c3d6dbd75373848c395` and the detached-signature hash was `42189dd43040cd5fe4ba71a963f8d7a402b6cd2284099b653f42ca73f4055f50`. The full fingerprint parsed from the key linked by ClamAV's verification guide was `5BADCA2665EF59DCF8A23D8B707F0DB480836771`. [Release assets](https://github.com/Cisco-Talos/clamav/releases/expanded_assets/clamav-1.5.4) and [official signature verification](https://docs.clamav.net/manual/Installing.html#verifying-clamavnet-downloads-with-gpg)

GnuPG reported importing the public key into the isolated keybox, then returned a failure because its agent could not start. The agent-free `gpgv` attempt interpreted the Windows absolute keyring argument as relative to its homedir and failed with `Can't check signature: No public key`. It reported the signature issuer as `707F0DB480836771`, which matches the end of the published key fingerprint. This issuer metadata alone does not establish authenticity. The setup paused before extraction.

That first attempt stopped before extraction. The authorized retry reused the same ZIP, signature, and official public key. It matched the full primary fingerprint of the public key and the isolated keybox, used `gpg --batch --no-autostart --homedir <isolated-home> --output <isolated-home>/talos-verifier.gpg --export <fingerprint>` to export a binary OpenPGP keyring, and used `gpgv --homedir <isolated-home> --keyring talos-verifier.gpg --status-fd 1 <ZIP.sig> <ZIP>`. Both pinned hashes matched again. `gpgv` exited successfully with `VALIDSIG 5BADCA2665EF59DCF8A23D8B707F0DB480836771`, dated 2026-08-07. Extraction took place after that check. The regular GnuPG keyring was left alone.

### Real Windows daemon verification on November 18, 2026

FreshClam fetched and validated the official `main.cvd` (version 63), `daily.cvd` (version 28187), and `bytecode.cvd` (version 339). The signed daily database reported a build time of 06:28 UTC on November 18 with 355,874 signatures. The foreground engine identified itself as ClamAV 1.5.4 and reported loading daily 28187. The local configs and logs are under `%LOCALAPPDATA%\StudyConnect-ClamAV-1.5.4`. Runtime limits were `StreamMaxLength 8M`, `MaxFileSize 8M`, `MaxScanSize 32M` and `MaxThreads 2`. The verified temporary process owned the only listener, `127.0.0.1:3310`.

| Check | Real result |
|---|---|
| Engine and health | `PING` returned `PONG`. The allowlisted admin route reported configured, reachable, responsive and `signatureDatabase=reported_loaded`. |
| Harmless attachment | A text upload through the authenticated route and private GridFS returned HTTP 200. The persisted state was `READY/CLEAN` with a scan timestamp. The adapter recorded 37 ms for this one scan. |
| Claim and retrieval | An authorized participant claimed the attachment and retrieved the matching bytes with HTTP 200. An account outside the conversation got HTTP 403. |
| Shutdown and outage | The test sent `SHUTDOWN` to the verified foreground daemon. The process exited and the listener disappeared. Health reported unreachable and last scan error `connection`. A new upload got HTTP 503 `ATTACHMENT_SCAN_UNAVAILABLE` and persisted `PURGE/SCAN_FAILED`. Attempting to claim it returned HTTP 404 and created no message. The existing clean attachment remained accessible to an authorized participant. |

The one-off command `node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/real-clamd-local-verification.test.ts` from `backend` passed **1 test**, with zero failures and zero skips. The verification harness was temporary. It used the real routes and a disposable wiredTiger replica set. `EXPERIMENTAL_CHAT_CLAMD_PORT=3310` and `EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN=true` were set only in that test process. The foreground scanner was stopped after verification. No detection fixture was used. Before activating required scanning for the pilot, verify the separately approved detection path, confirm signature update ownership, and decide how to handle historical files without a clean verdict.

After shutdown, `node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-clamd.test.ts tests/experimental-attachment-files.test.ts tests/experimental-direct.integration.test.ts` from `backend` passed **45 tests**, with zero failures and zero skips. These regression tests use mock responses and disposable MongoDB rather than the foreground ClamAV engine. The backend and frontend production builds, targeted ESLint, and Git whitespace checks also passed. The web build emitted its existing bundle-size warning.

## Synthetic custom-signature detection and historical readiness — November 18, 2026

To test the actual infected-verdict path without generating EICAR or using real malware, an isolated disposable signature directory was made from copies of the already verified official `main.cvd`, `daily.cvd`, and `bytecode.cvd`. The official signature files were not modified. A test-only NDB signature, `StudyConnect.TestMarker-20261118:7:*:7374756479636F6E6E65637473796E7468657469636D61726B657237663261393163343664`, matched the unique benign text marker `studyconnectsyntheticmarker7f2a91c46d` as ClamAV normalized text (target type 7). ClamAV's documented NDB format is `MalwareName:TargetType:Offset:HexSignature`; target 7 is normalized ASCII text and `*` scans at any offset. The harmless control file was clean; the marked fixture was detected by `clamscan` as `StudyConnect.TestMarker-20261118.UNOFFICIAL`. [Extended signatures](https://docs.clamav.net/manual/Signatures/ExtendedSignatures.html), [signature normalization](https://docs.clamav.net/manual/Signatures.html)

The same custom database was loaded by the actual temporary ClamAV 1.5.4 daemon on `127.0.0.1:3310`. `PING` returned `PONG`; `VERSION` reported `ClamAV 1.5.4/28187/Wed Nov 18 11:58:39 2026`; startup reported the copied official databases and custom test signature loaded. Through the real StudyConnect authenticated upload route and private GridFS pipeline, the marked fixture received an actual ClamAV infected verdict: upload returned HTTP 422 and metadata became `PURGE/INFECTED`. Claim and authorized download returned 404; unrelated-account download returned 403. The disposable database confirmed no message, sequence increment, mutation-feed entry, or successful notification. Cleanup transitioned the attachment to `PURGED` and removed its GridFS file and chunks. No other attachment was touched.

The clean control in the same isolated test reached `READY/CLEAN`, could be claimed, downloaded by an authorized participant (HTTP 200), and remained denied to an unrelated account (HTTP 403). With the daemon stopped, another upload returned HTTP 503 and `SCAN_FAILED`; it could not be claimed. A text-only message still succeeded. The temporary daemon was stopped, and port 3310 was no longer listening. The disposable custom signature directory and one-off test harness were removed; the verified portable installation and official signatures were preserved.

This is **real ClamAV synthetic custom-signature detection** and verification of StudyConnect's infected-file handling. It does not verify EICAR detection (EICAR was not generated or retried), and it does not establish broad detection coverage for malware. Mock-daemon tests remain a separate verification category.

### Historical attachment audit (prepared, not run)

No database was identified and authorized for this audit. In particular, the configured remote database was not contacted. The following read-only `mongosh` aggregation is prepared for a later explicitly identified pilot database, using a read-only database account. First independently confirm the target database name and connection, then select it in `mongosh`; do not paste a production URI into a shared log. This aggregation returns counts only and does not inspect file bytes or message text.

```javascript
db.experimental_chat_attachments.aggregate([
  {
    $lookup: {
      from: "experimental_chat_messages",
      let: { mid: "$messageId", cid: "$conversationId", aid: "$_id" },
      pipeline: [
        { $match: { $expr: { $and: [
          { $eq: ["$_id", "$$mid"] },
          { $eq: ["$conversationId", "$$cid"] },
          { $in: ["$$aid", { $ifNull: ["$attachments._id", []] }] }
        ] } } },
        { $limit: 1 },
        { $project: { _id: 1, deletedAt: 1 } }
      ],
      as: "liveMessage"
    }
  },
  { $set: {
    linkedToCommittedMessage: { $gt: [{ $size: "$liveMessage" }, 0] },
    linkedToLiveMessage: { $gt: [{ $size: { $filter: {
      input: "$liveMessage", as: "message", cond: { $eq: ["$$message.deletedAt", null] }
    } } }, 0] }
  } },
  { $group: {
    _id: null,
    total: { $sum: 1 },
    clean: { $sum: { $cond: [{ $eq: ["$scanStatus", "CLEAN"] }, 1, 0] } },
    skipped: { $sum: { $cond: [{ $eq: ["$scanStatus", "SKIPPED"] }, 1, 0] } },
    pendingScan: { $sum: { $cond: [{ $eq: ["$scanStatus", "PENDING_SCAN"] }, 1, 0] } },
    scanFailed: { $sum: { $cond: [{ $eq: ["$scanStatus", "SCAN_FAILED"] }, 1, 0] } },
    infected: { $sum: { $cond: [{ $eq: ["$scanStatus", "INFECTED"] }, 1, 0] } },
    missingVerdict: { $sum: { $cond: [{ $in: [{ $type: "$scanStatus" }, ["missing", "null"]] }, 1, 0] } },
    markedForCleanup: { $sum: { $cond: [{ $in: ["$status", ["PURGE", "PURGED"]] }, 1, 0] } },
    linkedToCommittedMessage: { $sum: { $cond: ["$linkedToCommittedMessage", 1, 0] } },
    committedWithoutClean: { $sum: { $cond: [
      { $and: ["$linkedToCommittedMessage", { $ne: ["$scanStatus", "CLEAN"] }] }, 1, 0
    ] } },
    currentlyAccessibleButWouldBeBlocked: { $sum: { $cond: [
      { $and: [
        "$linkedToLiveMessage",
        { $eq: ["$status", "ATTACHED"] },
        { $in: [{ $ifNull: ["$scanStatus", "MISSING"] }, ["SKIPPED", "MISSING"]] }
      ] }, 1, 0
    ] } }
  } },
  { $project: { _id: 0 } }
], { readConcern: { level: "majority" }, allowDiskUse: false }).toArray()
```

The last count estimates currently linked, non-deleted attachments that the existing optional-scan policy can serve but clean-only mode would deny. This is metadata-based and should be reviewed against the exact deployed code version before an activation decision. The query is bounded to one small lookup per attachment but may still be expensive on a large collection; run only with approval against the identified pilot database, during an appropriate low-traffic window. It has not been executed, so all historical counts and impact remain unknown.

For a future audit, do not read `backend/.env` or reuse its URI. Obtain explicit approval for a named database and an explicitly supplied read-only database account/target; connect manually to that target, verify `db.getName()` before running the aggregation, and do not echo or log the URI. The query performs only aggregation reads. It counts retained metadata rows; TTL-expired metadata and bytes already removed cannot be reconstructed. A tombstoned message still counts as a committed link and as committed-without-clean when appropriate, but does not count as currently accessible. `PURGE` and `PURGED` rows count as marked for cleanup but do not count as currently accessible. The impact count includes only `ATTACHED` rows with a live non-deleted message and a `SKIPPED` or missing/null verdict, matching the optional-mode access rule; other non-clean states are already inaccessible under the service's state filter.

The [official EICAR harmless anti-malware test file](https://www.eicar.org/download-anti-malware-testfile/) was authorized for an isolated pipeline test. ClamAV 1.5.4 started with the existing loopback-only configuration and replied `PONG` on `127.0.0.1:3310`. Windows then prevented PowerShell from reading the newly created 68-byte EICAR fixture for its integrity check, reporting that the file contained a virus or potentially unwanted software. The endpoint-protection product could not be identified from this process. The fixture never reached the StudyConnect upload route or `clamd`; no ClamAV detection verdict was obtained, and the real infected-attachment lifecycle test did not run. No Defender setting or exclusion was changed. The temporary daemon was stopped and the listener was absent afterward. Do not interpret this as proof of ClamAV EICAR detection.

The previously recorded real clean-file GridFS result and scanner-outage result remain verified. They do not verify an infected verdict. Existing mock protocol and lifecycle tests are separate from real-engine detection.

The requested historical metadata audit was not run. The project environment points to a remote database, and no explicitly identified authorized local pilot database was available. No database connection or attachment query was made. Consequently, historical aggregate counts and the number of currently accessible files that would become inaccessible are **unknown**. Do not infer these counts from disposable fixtures.

The approved historical policy remains: preserve old records and bytes; never silently mark them clean; do not automatically rescan or delete them; when required scanning is enabled, claims and new downloads require `CLEAN`. Thus old `SKIPPED`, missing, `PENDING_SCAN`, `SCAN_FAILED`, or `INFECTED` verdicts will not satisfy the clean-only rule. Their message and metadata remain stored, but their attachments will be unavailable through the experimental attachment endpoints. The number of affected historical files has not been measured; use the prepared read-only aggregate above only after the pilot database is explicitly identified and authorized.

### Signature maintenance and operational readiness

The verified signature set was `main.cvd` 63, `daily.cvd` 28187, and `bytecode.cvd` 339; `sigtool --info` reported successful verification and a daily build time of November 18, 2026 06:28 UTC. Run the configured `freshclam.exe --config-file=<freshclam.conf>` under an accountable operator's maintenance schedule, then review its result and use `sigtool.exe --info <database-file>` to check each database's signature, version, and build time. Do not treat the application's `PING`/`VERSION` health result as a freshness check; it establishes daemon responsiveness and a reported loaded database version only.

The application currently has no signature-age threshold or stale-signature alarm. A FreshClam failure or stale database therefore requires an operator to detect it from updater output and database build metadata, and to pause attachment uploads or stop the scanner-backed pilot until signatures are current. For the temporary Windows setup, run FreshClam only when the daemon is stopped, inspect all three database versions/build times, then restart `clamd` so it loads the updated set. No scheduled task, auto-start, or automatic reload is configured. Any future persistent deployment needs an assigned operator, monitored updater success/freshness, disk-space and daemon-health checks, a restart/reload procedure validated for the chosen config, and an outage response that keeps new uploads closed while preserving already clean authorized attachments.

The verified daemon self-check interval was reported as 600 seconds. The current local config does not enable ClamD's `RELOAD` command, and no updater, scheduled task, or persistent service is configured. For this portable setup, after an update the operator should stop and restart the temporary daemon, then confirm `PING`, `VERSION`, and signature metadata. ClamAV documents that `RELOAD` is available only when explicitly enabled; automatic signature freshness monitoring and alerting are not implemented in StudyConnect. [FreshClam signature management](https://docs.clamav.net/manual/Usage/SignatureManagement.html), [ClamD protocol](https://docs.clamav.net/manual/Usage/ClamdProtocol.html)

**Readiness:** real ClamAV clean, synthetic custom-signature detection, infected attachment rejection, and scanner-unavailable fail-closed paths are verified in disposable local data. EICAR detection remains **NOT VERIFIED** and was not attempted in this follow-up. Historical impact is **NOT AUDITED**. Mandatory scanning remains disabled in the normal runtime. Technical readiness for this detection path is established; operational readiness for mandatory pilot use remains incomplete until an operator owns signature freshness and outage response, and the authorized pilot attachment database is identified and its clean-only impact is quantified.

The current `backend/.env` has `EXPERIMENTAL_CHAT_CLAMD_PORT=3310` and `EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN=false`. Required mode is off, but the port still configures scanning for new uploads. Since the temporary daemon is stopped, a backend started with this file will fail new attachment uploads with scanner-unavailable errors; it will not silently skip scanning. Text-only messaging is unaffected. No runtime environment file was changed.

Two supported development modes are distinct: **A — scanner not configured:** omit `EXPERIMENTAL_CHAT_CLAMD_PORT` and keep `EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN=false`; new attachments retain the existing `SKIPPED` behavior. **B — scanner configured:** set the loopback port and run the local daemon; every new upload is scanned even when the required flag is false, so daemon downtime fails uploads closed. The required flag controls clean-only claims and downloads, including legacy attachments; it is not an on/off switch for scans when a scanner is configured. Do not apply either change to the normal `.env` without approval.

**C — mandatory scanning:** configure and run the loopback scanner and set `EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN=true` in an explicitly approved isolated runtime. New uploads scan, and claims/downloads require `CLEAN`. Historical attachments without a clean verdict remain stored with their messages and metadata but become inaccessible through experimental attachment endpoints. This mode has not been enabled in the normal runtime. Do not switch modes automatically.

### Windows operator runbook (portable local install)

The verified install is portable and user-scoped at `%LOCALAPPDATA%\StudyConnect-ClamAV-1.5.4`; it has no persistent Windows service, scheduled updater, or automatic startup. These steps are operational instructions only; they have not been installed as automation. Use a dedicated PowerShell window and the approved user account, never an elevated service account unless a separately reviewed deployment requires it.

```powershell
$root = Join-Path $env:LOCALAPPDATA 'StudyConnect-ClamAV-1.5.4'
$bin = Join-Path $root 'package\clamav-1.5.4.win.x64'
$db = Join-Path $root 'database'
$clamdConf = Join-Path $root 'clamd.conf'
$freshclamConf = Join-Path $root 'freshclam.conf'

# Before startup: confirm config binds only loopback and expected bounded sizes.
Select-String -Path $clamdConf -Pattern '^(TCPAddr|TCPSocket|StreamMaxLength|MaxFileSize|MaxScanSize|MaxThreads)'
Get-NetTCPConnection -State Listen -LocalPort 3310 -ErrorAction SilentlyContinue

# Start clamd in the dedicated foreground window; stop it there with Ctrl+C.
& (Join-Path $bin 'clamd.exe') "--config-file=$clamdConf"
```

Before starting, require `TCPAddr 127.0.0.1`, port `3310`, 8 MiB stream/file caps, the approved scan-size limit, and bounded daemon threads. If another process already owns port 3310, identify it and stop; never kill an unknown process or change firewall rules. After startup, verify that the listener's `LocalAddress` is exactly `127.0.0.1` with `Get-NetTCPConnection -State Listen -LocalPort 3310 | Select-Object LocalAddress,LocalPort,OwningProcess`. Verify engine responsiveness through the restricted admin health endpoint `GET /api/experimental-chat/v1/scanner/health` or a loopback `PING` (`PONG`) and `VERSION` check. A successful PING/VERSION indicates reachable/responsive and a version-reported loaded database; it is not a freshness verdict. The health endpoint requires an authorized admin and experimental access.

For manual signature maintenance, stop `clamd` first, then run the official updater using the existing config. Review the command's exit status and output; do not delete databases, use ad hoc mirrors, or repeatedly retry a failing download. Inspect each signed database's version and build time with `sigtool --info`; record the result and compare against the project owner's approved maximum age (currently **not set**). Restart the daemon only after the update succeeds, then recheck loopback listener, PING, VERSION, loaded-database report and database metadata. The installed config does not enable the ClamD `RELOAD` command; the verified operational approach is stop/update/restart. [FreshClam maintenance](https://docs.clamav.net/manual/Usage/SignatureManagement.html), [ClamD protocol commands](https://docs.clamav.net/manual/Usage/ClamdProtocol.html)

```powershell
# Run only while clamd is stopped; this contacts official ClamAV signature distribution.
& (Join-Path $bin 'freshclam.exe') "--config-file=$freshclamConf"
if ($LASTEXITCODE -ne 0) { throw "FreshClam failed with exit code $LASTEXITCODE; do not start or rely on stale signatures." }

# Inspect signed database metadata (repeat for all three files).
& (Join-Path $bin 'sigtool.exe') --info (Join-Path $db 'main.cvd')
& (Join-Path $bin 'sigtool.exe') --info (Join-Path $db 'daily.cvd')
& (Join-Path $bin 'sigtool.exe') --info (Join-Path $db 'bytecode.cvd')
```

Watch available space on the install volume and inspect the dedicated foreground stdout/stderr logs if process output was redirected by an approved operator. Do not enable verbose file-content logging. On FreshClam failure, signature age beyond the yet-to-be-approved threshold, invalid database verification, missing database, or daemon health failure: do not claim scanning is healthy. For a configured scanner, pause new attachment uploads by stopping the daemon (the existing application rejects new uploads); preserve the required flag if mandatory mode is active. Previously CLEAN attachments remain subject to current conversation authorization. Do not turn required scanning off during an outage because that can expose legacy SKIPPED/missing-verdict files. If recovery will be prolonged, disable the experimental chat feature gate (`EXPERIMENTAL_CHAT_ENABLED=false`) through its approved runtime procedure and restart the backend; this disables the experimental system without changing Stream Chat. Restore only after signatures, daemon health, and a harmless clean-file pipeline check are verified.

**Operational ownership: UNASSIGNED.** Before mandatory scanning activation, an operator must accept responsibility for scheduled signature checks/updates, approved freshness limits, health and disk monitoring, outage response, safe start/stop and update/restart, documenting scan errors without attachment contents, and keeping the daemon loopback-only. There is no automatic update, stale-signature alert, automatic restart, or multi-instance scanner coordination. Each future server instance would need its own approved scanner service and consistent signature freshness controls; the current pilot and scan concurrency are single-process.

### Follow-up regression checks

The isolated command `node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-clamd.test.ts tests/experimental-attachment-files.test.ts tests/experimental-direct.integration.test.ts tests/experimental-group-messaging.integration.test.ts tests/resource.integration.test.ts tests/upload-initiate-route.test.ts` from `backend` passed **81 tests in 6 files**, with zero failures and zero skips. It used a disposable MongoDB replica set, disabled dotenv loading, pointed the unused fallback database URI to loopback, left required scanning false, and removed the live scanner-port setting. The first sandboxed attempt could not connect to the ephemeral MongoMemoryReplSet port (`EACCES`) and was stopped; the same isolated selection passed when rerun with local test networking permission. This did not run the real EICAR pipeline test, which stopped before Vitest could start.

For the prior detection follow-up, the six-file regression selection passed **81 tests** and the real custom-signature route harness passed in isolated data. For operational-readiness preparation, a disposable MongoDB replica-set test verified the documented audit aggregation against synthetic records spanning every scan state, absent/null verdicts, PURGE/PURGED rows, live and deleted messages, and unlinked records. The expected aggregate was `total=11`, `clean=3`, `skipped=3`, `pendingScan=1`, `scanFailed=1`, `infected=1`, `missingVerdict=2`, `markedForCleanup=5`, `linkedToCommittedMessage=5`, `committedWithoutClean=3`, and `currentlyAccessibleButWouldBeBlocked=2`. These are fixture counts only, not pilot data. The complete seven-file regression selection passed **82 tests in 7 files, 0 failures, 0 skips**. `npm run build -w backend`, `npm run build -w web`, and targeted ESLint passed; Vite reported the existing large-chunk warning. `git -c core.fsmonitor=false diff --check` and trailing-whitespace checks on changed docs passed. No live or configured database was contacted.

`npm run build -w backend` and `npm run build -w web` passed. Vite reported the existing large-bundle warning. Targeted ESLint passed for the scanner implementation and mock protocol test. An expanded lint command that also included the existing one-off real detection harness reports an unused `_chunk` variable at line 24; that harness was not edited. `git -c core.fsmonitor=false diff --check` and trailing-whitespace checks on the updated documentation passed.

## Files changed

| Files | Purpose |
|---|---|
| [Clamd adapter](../backend/src/modules/experimental-chat/clamd-scanner.ts) | New bounded streaming adapter and health probe. |
| [Scanner boundary](../backend/src/modules/experimental-chat/attachment-scanner.ts), [attachment service](../backend/src/modules/experimental-chat/attachment-service.ts), [experimental routes](../backend/src/modules/experimental-chat/routes.ts) | Shared deadline, active cancellation, runtime wiring and restricted diagnostics. |
| [Environment schema](../backend/src/config/env.ts), [environment example](../backend/.env.example) | Validate and document the optional loopback port. |
| [Protocol tests](../backend/tests/experimental-clamd.test.ts), [attachment integration tests](../backend/tests/experimental-direct.integration.test.ts), [test synchronization helper](../backend/tests/helpers/deferred.ts) | Loopback framing, scanner behavior, GridFS staging and claims, cancellation, revocation, restart residue and diagnostic access. |
| This guide, [experimental chat guide](EXPERIMENTAL_CHAT.md), [readiness review](EXPERIMENTAL_CHAT_FINAL_REVIEW.md) | Setup, rollback and evidence. |

## Reproducing verification

Run from `backend` in an isolated local test shell with disposable database and storage fixtures.

```powershell
$env:DOTENV_CONFIG_PATH = Join-Path (Get-Location) '.test-tmp/no-dotenv'
$env:STORAGE_MODE = 'LOCAL'
$env:B2_ENABLED = 'false'
$env:TEMP = (Resolve-Path '.test-tmp').Path
$env:TMP = $env:TEMP
$env:UPLOAD_DIR = Join-Path $env:TEMP 'scanner-regression-uploads'
Remove-Item Env:EXPERIMENTAL_CHAT_CLAMD_PORT -ErrorAction SilentlyContinue
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-clamd.test.ts tests/experimental-attachment-files.test.ts tests/experimental-direct.integration.test.ts tests/experimental-group-messaging.integration.test.ts tests/experimental-community.integration.test.ts tests/experimental-chat.test.ts tests/security-middlewares.test.ts tests/academic-moderation.integration.test.ts tests/resource.integration.test.ts tests/upload-initiate-route.test.ts tests/storage.test.ts tests/stream.test.ts tests/stream-channels.test.ts
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-clamd.test.ts tests/experimental-direct.integration.test.ts
node ../node_modules/eslint/bin/eslint.js src/config/env.ts src/modules/experimental-chat/clamd-scanner.ts src/modules/experimental-chat/attachment-scanner.ts src/modules/experimental-chat/attachment-service.ts src/modules/experimental-chat/routes.ts tests/experimental-clamd.test.ts tests/experimental-direct.integration.test.ts tests/helpers/deferred.ts
node ../node_modules/typescript/bin/tsc --project tsconfig.json --noEmit
```

Run from the repository root.

```powershell
npm run build -w backend
$env:GOMAXPROCS = '2'
$env:GOMEMLIMIT = '512MiB'
npm run build -w web
git -c core.fsmonitor=false diff --check
```

The backend regression passed **175 tests across 13 files** with zero failures and one skip for live B2. It includes 12 loopback protocol tests, 28 direct messaging and attachment integration tests, group messaging and authorization, Academic Vault resource authorization, and offline Stream coverage. The focused rerun passed all 40 tests. The MongoDB integration streamed real fixture bytes from private GridFS through the adapter to a mock daemon and exercised an outage. Both production builds, targeted ESLint and Git diff checks passed. The web build emitted its existing bundle-size warning. The separate test-inclusive TypeScript check reported 22 errors outside the scanner changes.
