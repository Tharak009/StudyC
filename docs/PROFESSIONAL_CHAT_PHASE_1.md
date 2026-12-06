# Professional chat workspace | Phase 1

`/experimental/chat/new` runs inside the existing protected route and checks the same account-scoped experimental capability before mounting the workspace or opening a socket. The diagnostic page remains at `/experimental/chat`. The main app navigation and Stream-powered `/chat` retain their existing routes.

## Design and structure

StudyConnect’s Inter typography, Cobalt Mist and Frost Glaze theme tokens, shared buttons, and Lucide icons carry through the new workspace. Navigation and details use quiet surfaces and a single cobalt accent. The conversation is the main visual focus. Lightweight control transitions respect reduced motion.

| Component | Responsibility |
| --- | --- |
| `ExperimentalChatPage` | Route presentation, capability states, chat section navigation, and one account-scoped socket lifecycle |
| `ChatWorkspaceLayout` | Sidebar, conversation region, loading and empty states, and mobile back navigation |
| `DirectWorkspace` and `CommunityWorkspace` | Existing inbox, user-ID conversation opener, community/group lists, and permission queries |
| `ConversationView` and `ConversationMessage` | Shared message history, recovery, composer, threads, replies, editing, deletion, reactions, read positions, typing, file uploads, and voice recording |
| `ChatConversationFrame` | Conversation header and details based on authorized history and group access |

At 1200 pixels and above, details open inline beside the conversation. From 768 to 1199 pixels, the sidebar narrows and details open in a native modal that supports Escape and focus restoration. Below 768 pixels, the chat list and selected conversation each take the full width. Back returns to the list and restores focus when the original control is still present. The timeline and a long composer can scroll independently. The workspace uses dynamic viewport height and bottom safe-area padding.

## Behavior and scope

The inbox uses existing peer names, avatars, previews, and timestamps. Group details use the existing group description, role, and permissions. Read receipts remain available in the message area. Access loss removes the protected conversation view, including details and composer. Account switches remount the capability gate and workspace, aborting the old account’s work through the existing cleanup paths.

Functional controls include existing conversation opening by user ID, channel selection, details, mobile back, and retry actions backed by current requests. Future search belongs in the sidebar above its lists. Student discovery, shared-file browsing, member directories, and inbox presence or unread badges without API data remain deferred.

## Verification

The component suite covers gating, loading, retry, empty lists, navigation, details, revocation, and account switching. The browser case uses synthetic accounts and a disposable loopback database to exercise sending and receiving, desktop details, tablet Escape and focus restoration, portrait and landscape bounds, thread navigation, mobile back, and group permissions. See the browser fixture test for reproduction.

Build and run the browser fixture from the repository root with PowerShell.

```powershell
node web/scripts/build-experimental-e2e.mjs
Push-Location backend
$env:DOTENV_CONFIG_PATH = Join-Path (Get-Location) '.test-tmp/no-dotenv'
$env:MONGOMS_RUNTIME_DOWNLOAD = 'false'
$env:EXPERIMENTAL_CHAT_BROWSER = 'true'
$env:EXPERIMENTAL_CHAT_UI_CAPTURE = 'true'
$env:EXPERIMENTAL_CHAT_CLAMD_PORT = ''
$env:EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = 'false'
node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/experimental-chat.browser.test.ts -t 'opens the professional chat layout'
Pop-Location
```

Optional capture writes [the desktop screenshot](../backend/.test-tmp/studyconnect-chat-desktop.png) and [the mobile viewport screenshot](../backend/.test-tmp/studyconnect-chat-mobile.png) to the local browser fixture directory. The screenshots show conversations between synthetic test accounts.

The frontend component run passed 41 tests across the chat, direct message, and voice suites. The combined Chrome and backend regression run passed 72 tests with zero failures or skips across the browser, direct messaging, group messaging, and experimental namespace files. Chrome 157.0.8103.79 passed all eight browser cases, including the new viewport case. Backend and frontend production builds passed. Vite reported its large chunk advisory. Targeted ESLint passed for the chat implementation and browser test files. Including `src/app.tsx` reports 14 existing lint errors, reproduced with the new route line removed from the lint input. Git's whitespace check and a separate scan of the new files passed.

Edge 158.0.4370.33 could not start under the existing headless harness in two attempts, including a retry with a workspace-local profile. The selected browser case never ran. Vitest reported eight skipped cases and a failed suite, with a teardown timeout after the launch error. Physical device and on-screen keyboard behavior still need device testing. This route is a gated development preview.
