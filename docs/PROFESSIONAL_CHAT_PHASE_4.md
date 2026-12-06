# Professional Chat Phase 4

The gated workspace at `/experimental/chat/new` uses the existing conversation history, Socket.IO subscription, composer, mutations, read positions, and private attachment components. The diagnostic route at `/experimental/chat` retains its inline actions. Stream Chat remains the primary provider.

`ConversationView` continues to use `useDirectHistory` for paginated history and durable mutation recovery, `directApi` for message, thread, and reaction operations, and the existing Socket.IO send with its HTTP fallback. `useConversationActivity` handles typing and read positions. `AttachmentComposer`, `VoiceRecorder`, and `MessageAttachments` still use the existing private attachment flow.

## Timeline and message actions

- The timeline aligns the account's messages to the right and other messages to the left. Group messages include the sender name and an avatar or initial where available. Consecutive live messages by the same sender within five minutes share a visual group. The full sender label remains available to assistive technology.
- Day breaks use the browser's local calendar, with Today and Yesterday for recent history. Timestamps use the browser locale. React renders message text as text, preserving line breaks and wrapping long words and URLs.
- The visible Message actions disclosure uses regular buttons and Tab navigation. Escape closes it and restores focus. Thread is a separate quick action. Copy uses the browser clipboard and reports failure if access is denied.
- Editing keeps the original visible until the server confirms the revision. Deletion prompts for confirmation and leaves the server's tombstone in position. Reactions use the existing supported set and server-confirmed counts, with pressed state and a per-control in-flight mutation guard.

## Reply, thread, and composer

- Selecting Reply focuses the composer and shows the available author and a short preview. A quote focuses the loaded original or fetches it through the authorized message endpoint. Tombstones use a generic deleted notice.
- The thread uses a side panel when the workspace is wide enough and details are closed. At narrower widths it takes over the conversation area. Close thread and Escape return to the timeline. The opening control regains focus when it remains available. Each thread uses the same composer with an independent text field value and keeps replies out of the main timeline.
- The workspace keeps bounded, in-memory unsent text drafts for the eligible account across ordinary navigation. Drafts are scoped by conversation and thread. Account changes discard the cache, and detected conversation revocation clears its drafts. Attachment staging, reply targets, and retry state follow the existing mounted conversation lifecycle. A send attempt removes the text from the navigation cache to avoid offering an unconfirmed send as a new draft. Within the conversation, a failed send still retains the draft and its retry key.
- Group Enter-to-send remains active. Shift+Enter allows multiline input, and composition events are excluded from sending. In DMs Enter retains its multiline behavior and Send submits the message.
- The timeline follows new messages near the bottom. Older pagination anchors the first visible message. Jump to latest returns a reader who has scrolled away. Existing cursors, deduplication and durable recovery determine message order.
- Typing shows a group sender's name when a single typing participant can be matched to authorized loaded history. Otherwise the notice is generic. Typing remains process-local. Read cues use the existing server-confirmed positions. Image, document, and audio rendering continue through the private attachment components.

## Verification
- Frontend component and voice suites passed 49/49. A prior run hit the default five-second timeout in the existing attachment retry test under concurrent verification. The rerun used a 15-second timeout with the same assertions.
- Backend DM, group, and Socket.IO regression suites passed 65/65. Both production builds exited successfully. Vite reported its bundle-size warning.

- Chrome 158.0.8127.37 on Windows (build 26300) passed all 10 browser cases with zero failures or skips. The suite covered DM and group flows, guarded navigation and membership changes, recovery, attachments, synthetic voice, responsive navigation, and the professional messaging journey.
- Edge 158.0.4370.45 on Windows (build 26300) passed the selected professional journey. One passed, zero failed, and nine were outside the filter. This run exercised desktop details, tablet dialog focus, narrow viewport layout, quote navigation, reaction sync, tombstones, and thread draft isolation.
- A generated bundle was interrupted during an earlier browser run. Eight Chrome cases then failed before the login form mounted. The last two cases ran after the bundle was rebuilt and passed. A subsequent Chrome run passed nine cases. The remaining assertion matched an earlier test’s tombstone before the new deletion arrived. The final Chrome run passed after the test waited for the new reply body to disappear as well.
- Screenshots from the isolated Chrome fixture are in `backend/.test-tmp/` as `studyconnect-phase4-chat-desktop.png`, `studyconnect-phase4-chat-mobile.png`, and `studyconnect-phase4-thread-mobile.png`.

Targeted ESLint and the Git and Phase 4 file whitespace checks passed.

Commands are shown from the repository root unless a workspace is named.

- Web, from `web/`: `node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 --testTimeout=15000 src/test/experimental-chat.test.tsx src/test/experimental-direct.test.tsx src/test/experimental-voice.test.tsx`.
- Backend, from `backend/`: `node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-direct.integration.test.ts tests/experimental-group-messaging.integration.test.ts tests/experimental-chat.test.ts`.
- Browser fixture: `node web/scripts/build-experimental-e2e.mjs`. From `backend/`, run `node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat.browser.test.ts`, with `EXPERIMENTAL_CHAT_BROWSER=true` and `EXPERIMENTAL_BROWSER_BINARY` pointing at the installed browser. The Edge launch probe adds `-t 'opens the professional chat layout'`.
- The backend and browser commands use a nonexistent `DOTENV_CONFIG_PATH` under the test directory, `MONGOMS_RUNTIME_DOWNLOAD=false`, an empty `EXPERIMENTAL_CHAT_CLAMD_PORT`, and `EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN=false` in the test process. The test harness uses disposable database fixtures and test accounts.
- Builds: `npm run build -w backend` and `npm run build -w web`.
- ESLint, from `web/`: `node ../node_modules/eslint/bin/eslint.js src/features/experimental-chat/ConversationMessage.tsx src/features/experimental-chat/ConversationView.tsx src/features/experimental-chat/CommunityWorkspace.tsx src/features/experimental-chat/ExperimentalChatPage.tsx src/features/experimental-chat/useConversationActivity.ts src/features/experimental-chat/chat-drafts.ts src/features/experimental-chat/conversation-ui.ts src/test/experimental-direct.test.tsx`. From `backend/`: `node ../node_modules/eslint/bin/eslint.js tests/experimental-chat.browser.test.ts`.
- Whitespace: `git -c core.fsmonitor=false -c core.safecrlf=false diff --check`. Phase files that Git sees as untracked need a separate whitespace scan.

Viewport emulation covers layout and browser input within the test harness. Physical mobile devices, native mobile keyboards, and manual screen-reader behavior were outside the automated coverage. Drafts are local to the mounted workspace and are discarded on reload. Clipboard use depends on browser permission. Phase 5 attachment and voice redesign and Phase 6 search and notifications are deferred.
