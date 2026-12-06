# Professional Chat Phase 2 | Direct messages and student discovery

Open `/experimental/chat/new` with an eligible development or test account. **Search chats** filters existing direct conversations by name. **New Message** opens a student picker. The diagnostic route at `/experimental/chat` still has the ID-based opener.

## Discovery and conversation creation

- `StudentPicker` uses the existing theme and native dialog focus management. It waits 300 ms after typing. Queries are keyed by account and search term, consume the request abort signal, and are discarded when the picker unmounts. The picker covers initial guidance, loading, no matches, request errors, and opening a conversation.
- `GET /api/experimental-chat/v1/students?q=...` requires an authenticated active account and the experimental allowlist. It consumes the existing shared per-account read budget of 150 requests per minute. It accepts a trimmed name of 2–80 characters without control characters and treats regex metacharacters literally. It examines a bounded candidate page with a database time limit and returns at most 20 results. Broad queries may require more of the name. Results have no discovery cursor.
- The endpoint returns only the internal ID required to open a conversation, display name, safe avatar URL when available, department, and academic year. It excludes the requester, inactive accounts, non-students, non-allowlisted accounts, and blocks in either direction. The general user search also matches roll numbers. Its wider response and eligibility rules made it unsuitable for this picker.
- The platform's connection-scope preference is stored in the local browser. It has no persisted per-peer setting available to the backend. Experimental discovery applies the existing server gate, account status, student role, and block rules. A discovered result is advisory and may become stale.
- Selecting a result passes its ID to the existing `POST /api/experimental-chat/v1/conversations/direct` endpoint. That endpoint revalidates both accounts and block state and resolves the canonical participant pair. The UI blocks repeated submission while the request is pending. Success selects the conversation and refreshes the inbox. The existing composer handles all subsequent sends.

## Inbox and responsive behavior

Inbox filtering covers loaded pages only and preserves server order. **More conversations** still uses the original cursor. Rows show canonical previews, last activity, avatar or an initial, and the selected state. Existing deletion and attachment previews come from the messaging service. The header and details continue to use the selected participant's authorized conversation data.

The picker uses a bounded scrolling dialog with visual viewport sizing on narrow screens. Closing it restores focus to **New Message**. Successful selection focuses the composer on wider viewports and leaves the mobile keyboard closed until the user chooses to type. Mobile **Back to chats** returns to the inbox. Account and capability changes remount the existing workspace and clear private UI state.

Server inbox search, presence, notifications, shared file browsing, and the group workspace redesign remain deferred.

## Verification commands

Run from the repository root. Backend tests use the same no-dotenv, loopback-only fixture setup as the Phase 1 guide.

```powershell
npm run build -w backend
npm run build -w web
node web/scripts/build-experimental-e2e.mjs
git -c core.fsmonitor=false -c core.safecrlf=false diff --check
```

From `web`, run the experimental chat, direct, and voice component suites. From `backend`, run the experimental direct, group messaging, and namespace suites. Set `EXPERIMENTAL_CHAT_BROWSER=true` for the Chromium fixture with `tests/experimental-chat.browser.test.ts`. Setting `EXPERIMENTAL_BROWSER_BINARY` selects an installed browser. The new browser case signs in synthetic accounts, discovers a student, sends a message, uses mobile back navigation and chat filtering, and checks that selecting the same student reopens the canonical DM.

| Check | Result |
| --- | --- |
| Experimental chat, direct, and voice component suites | 43 passed across 3 files |
| Experimental direct, group messaging, and namespace suites | 65 passed across 3 files |
| Chrome 157.0.8103.79 browser suite | 9 passed, including student discovery and canonical reopen at a 390 px viewport |
| Edge 158.0.4370.33 targeted discovery attempt | Edge exited with code 0 before publishing a DevTools endpoint, with a fresh workspace-local profile. The page never loaded. Vitest reported 9 skipped cases and a failed suite with a teardown timeout. |
| Frontend and backend production builds | Both passed. Vite emitted the existing large chunk advisory. |
| Targeted ESLint and whitespace | Passed for the Phase 2 code and tests |

The Edge failure occurred during browser startup before app navigation. Physical mobile devices and native on-screen keyboards remain unverified.
