# StudyConnect Chats and Communities UI report

**Scope:** Source code and repository documentation only; the running UI was not inspected. Provider configuration, live data, and runtime behavior are therefore unverified. No secrets, credentials, or account IDs are included.

## 1. Entry points and navigation

| Route | Entry / first view | Provider or backend |
|---|---|---|
| `/chat` | Protected route in the shared messaging workspace. Main icon rail: **Chats**, **Study Circles**, **Call History**, **Study Meetings**, **Settings**; **Locked Chats** appears when applicable. Opens Direct Messages by default, with conversation sidebar and “Welcome to StudyConnect Chat” empty pane. | Stream Chat React SDK via `StreamChatProvider`; app API also supplies data and Stream credentials. (`web/src/app.tsx`, `web/src/components/layout/unified-workspace-layout.tsx`, `web/src/pages/chat.page.tsx`) |
| `/direct-messages` | Compatibility redirect to `/chat?mode=dms`. | Same as `/chat`. (`web/src/pages/direct-messages.page.tsx`) |
| `/communities` | Protected **Study Circles** workspace. Joined-community sidebar plus a discovery page; selecting a joined circle opens its overview and selecting a group opens its channel. | REST community/group APIs; Stream Chat for group messages. (`web/src/components/community/communities-workspace-layout.tsx`, `web/src/components/community/community-group-chat-view.tsx`) |
| `/experimental/chat` | Protected, not linked from main navigation. Basic **Experimental Chat** page opens with **Communities** selected, access status, and **Communities** / **Direct Messages** switcher. | `/api/experimental-chat/v1` REST and Socket.IO; experimental message service, not Stream. (`web/src/features/experimental-chat/ExperimentalChatPage.tsx`) |
| `/experimental/chat/new` | Protected, not linked from main navigation. Polished variant titled **Chat**, with **StudyConnect**, **Back to dashboard**, connection status, persistent section navigation, and **Direct Messages** selected first. | Same experimental REST and Socket.IO backend. `professional` changes presentation, not provider. (`ExperimentalChatPage.tsx`, `ChatWorkspaceLayout.tsx`) |

Experimental access requires sign-in and passing the backend capability gate. Relevant variable names are `EXPERIMENTAL_CHAT_ENABLED`, `EXPERIMENTAL_CHAT_ACCOUNT_IDS`, and `NODE_ENV`. Writes can also be unavailable without MongoDB transaction support. See `docs/EXPERIMENTAL_CHAT.md`.

## 2. Desktop layout walkthrough

### Direct Messages: open, select/start, read, send

**Primary `/chat`:** Open **Chats** in the icon rail. The sidebar heading is **Chats**; controls include global message search, notification settings, and **New chat**. **Search conversations…** filters existing rows. A row shows peer/avatar, presence dot when online, preview, time, unread count, and an options menu. Its actions pin, mute, mark read/unread, archive, or delete the chat for the current user. Select a row to open its Stream channel in the right pane. The header shows the peer, presence/student detail, and call, call history, mute, conversation search, starred-message, and chat-info controls. Messages use Stream history and thread UI. The composer supports text and message tools, attachments, and voice notes. Enter sends; Shift+Enter adds a line. Failed sends retain the text and show an error. (`web/src/components/chat/UnifiedChatSidebar.tsx`, `web/src/components/chat/StreamChannelView.tsx`, `web/src/components/chat/StreamMessageComposer.tsx`)

**Experimental `/experimental/chat/new`:** Opens on **Direct Messages**. Sidebar has **Conversations**, **New Message**, and **Search chats**. **New Message** opens **Search students**; selecting an eligible result opens the conversation and focuses the composer. Header shows peer and **Conversation details**; details include posting availability. The message pane has **Older messages**, message actions, and **Attach images**, **Attach documents**, **Record voice note**, and **Send**. There are no experimental call buttons, unread inbox counts, or message-history search. (`DirectWorkspace.tsx`, `StudentPicker.tsx`, `ConversationView.tsx`)

Switching primary conversations remounts the channel view; composer text is stored in local storage per channel. There is no app-level per-channel scroll-position restore; Stream controls its history behavior. In the experimental workspace, text drafts are keyed by conversation/thread in in-memory workspace state; success clears the matching saved text, failure retains it for retry. Reload/account switch clears these browser-only drafts. The experimental timeline moves to latest when near the bottom and preserves an anchor while loading older messages; reopening a switched-away conversation starts at latest. (`StreamMessageComposer.tsx`, `ConversationView.tsx`, `useDirectHistory.ts`)

### Communities: select community, group, thread, reply

**Primary `/communities`:** Choose **Study Circles** in the icon rail. Its sidebar shows joined circles, **Search study circles**, discovery, and **Create Study Circle**. The main **Study Circles** page displays discoverable circles; **Join** joins immediately where allowed, while application/private policies can send a request. Selecting a joined circle opens its overview and expands groups; choose a group to open the Stream channel. The header shows group/community context and **Stream Channel**. It offers call/stage, call history, mute, search, starred messages, and **Group information**. Stream messages support replies/threads. The group information drawer shows name, description, type, and parent community. Non-owners see a read-only notice in announcement groups. (`communities-list.page.tsx`, `community-directory-sidebar.tsx`, `community-group-chat-view.tsx`, `StreamChannelView.tsx`)

**Experimental `/experimental/chat/new`:** Choose **Communities** in section navigation. Sidebar lists accessible communities and shows category, visibility, membership role, and read-only status. Select one to show **Discussion groups**; **Back to communities** returns to the community list. Select a group to open its experimental conversation. Header shows group/community and membership/posting status; **Conversation details** lists group type, visibility, membership, read, posting, and moderation permissions. **Thread** opens a separate flat thread panel; **Close thread** returns to the timeline. (`CommunityWorkspace.tsx`, `ConversationView.tsx`)

The experimental back controls are mobile-only; on desktop, select another sidebar item. Switching away unmounts the active conversation, so text drafts remain in workspace memory but attachments are local component state and uploads abort on unmount. No scroll restoration is implemented. (`ChatWorkspaceLayout.tsx`, `useAttachmentDrafts.ts`)

## 3. Feature inventory

| Feature | Primary UI | Experimental UI | What the user sees or does | Evidence |
|---|---|---|---|---|
| Direct messages | Stream conversations | Experimental inbox; `/new` includes student picker | Primary **New chat** searches students via app user search. Experimental **Search students** searches eligible students by name. `/experimental/chat` instead asks for a peer’s StudyConnect user ID. | `UnifiedChatSidebar.tsx`; `StudentPicker.tsx`; `docs/EXPERIMENTAL_CHAT.md` |
| Community discovery/membership | Working join/request UI | No join/discovery UI | Primary can join or request access. Experimental only lists accessible memberships; opening a group does not join or provision Stream. | `communities-list.page.tsx`; `CommunityWorkspace.tsx` |
| Group navigation | Joined circles and groups | Accessible communities and discussion groups | Primary routes into group channels. Experimental filters names and paginates lists. | `community-directory-sidebar.tsx`; `CommunityWorkspace.tsx` |
| Text, history, threads | Stream-backed | Experimental API + socket | Both load history and send text. Experimental supports older history, Saved/Read DM states, typing, edits, delete, six reactions, and flat threads. | `StreamChannelView.tsx`; `ConversationView.tsx`; `ConversationMessage.tsx` |
| Attachments and voice notes | Stream uploads, recorder/player | Private staged uploads, recorder/player | Both expose image/document and voice-note UI. Experimental allows up to four files/message; images preview, PDF/TXT download, and failed uploads can retry/restage. | `StreamMessageComposer.tsx`; `AttachmentComposer.tsx`; `VoiceRecorder.tsx`; `docs/EXPERIMENTAL_CHAT.md` |
| Search | Global and channel message search | Sidebar filters only | Primary searches message text with scope, sender, date, and attachment-type filters. Experimental search filters chat/community/group names and eligible students, not message history. | `GlobalMessageSearchModal.tsx`; `DirectWorkspace.tsx`; `CommunityWorkspace.tsx` |
| Unread and read state | Unread counts; mark read/unread | Read-position labels; no inbox unread badges | Experimental shows **Saved**, **Read**, and **Read up to here**; these are not unread counters. | `UnifiedChatSidebar.tsx`; `ConversationMessage.tsx` |
| Presence and typing | Online/active presence and typing | Typing only; no online status | Experimental typing indicator is best-effort. | `StreamChannelView.tsx`; `useConversationActivity.ts` |
| Calls | Voice/video, group calls/stages, history | No call controls | Primary buttons trigger call signaling; successful setup depends on server configuration. | `StreamChannelView.tsx`; `backend/src/sockets/call.socket.ts` |
| Group details | Information drawer | **Conversation details** panel/dialog | Primary shows group information; experimental also shows permission facts. | `community-group-chat-view.tsx`; `CommunityWorkspace.tsx` |
| Moderation and extras | Report/message actions, announcement read-only, academic moderation; pin/archive/mute, reactions, polls, starred messages | Role-based delete, edits/reactions, copy text, academic policy | Experimental owners/moderators can delete others’ group messages; blocked academic-policy sends do not commit. | `MessageActionMenu.tsx`; `ConversationMessage.tsx`; `docs/EXPERIMENTAL_CHAT.md` |

Primary chat is Stream-backed; experimental chat uses a separate REST/Socket.IO service. Experimental attachment scanning depends on backend configuration, and academic moderation does not inspect attachment contents. External provider availability was not checked.

## 4. Roles and important UI states

- **Active experimental members** can read/post when writes are available. Owners and active moderators can delete others’ group messages; only an author can edit their own. Details expose membership, posting, and moderation permissions.
- **Muted experimental members** can read history and committed attachments, but cannot post or moderate; the composer is replaced by a read-only notice. (`docs/EXPERIMENTAL_CHAT.md`, `ConversationView.tsx`)
- **Revoked access:** experimental UI removes the inaccessible conversation/group, clears its text draft and message/thread/original-message data, and reports unavailable. Access changes are handled through socket updates and periodic checks. Primary provider-managed revocation behavior is not verified.
- **Loading/empty:** examples include **Checking chat access…**, **Connecting**, **Loading direct conversations…**, **Loading communities…**, **Loading groups…**, **Loading message history…**, **No direct conversations yet**, **No accessible communities**, **No discussion groups available**, and **No messages yet**. Retry controls exist for access, history, lists, subscriptions, and opening conversations.
- **Disconnected/failure:** `/new` shows **Connection lost** or **Connection error** with **Retry connection**. Failed messages remain marked **Failed**, retain text/files, and can be retried where available. Failed uploads show errors with retry/remove controls.
- **Policy blocks:** experimental policy blocks do not commit and preserve the text draft; invalid enabled policy reports unavailable. Primary local Strict Study Mode and server moderation rejections also leave composer text intact; repeated local violations may start a timeout. (`StreamMessageComposer.tsx`, `ConversationView.tsx`)

## 5. Design handoff

Reuse/reference these components:

- `web/src/features/experimental-chat/ChatWorkspaceLayout.tsx` — sidebar/center, mobile back, empty/loading states, details panel/dialog.
- `web/src/features/experimental-chat/chat-workspace.css` — responsive workspace, message, thread, and composer styles.
- `web/src/features/experimental-chat/ConversationView.tsx` and `ConversationMessage.tsx` — timeline, thread, send/retry, message actions, read state.
- `web/src/features/experimental-chat/AttachmentComposer.tsx`, `VoiceRecorder.tsx`, `MessageAttachments.tsx` — attachments and voice notes.
- `web/src/features/experimental-chat/DirectWorkspace.tsx`, `CommunityWorkspace.tsx`, `StudentPicker.tsx` — experimental selection and navigation.
- `web/src/components/chat/StreamChannelView.tsx`, `StreamMessageComposer.tsx`, `web/src/components/chat/modals/GlobalMessageSearchModal.tsx` — primary chat behaviors and controls.
- `web/src/components/community/communities-workspace-layout.tsx`, `community-directory-sidebar.tsx`, `community-group-chat-view.tsx` — primary Communities layout/navigation.

**Preserve:** section navigation, student picker, community/group selection, access/connection states, read-only membership, details permissions, separate flat thread panel, and recoverable failed-send drafts. Keep experimental search scoped to names/students. Avoid implying experimental calls, online presence, unread inbox badges, message-history search, community joining, or Stream channel provisioning.

**Documentation differences:** `docs/EXPERIMENTAL_CHAT.md` describes `/experimental/chat` with a peer user ID; `/experimental/chat/new` instead has the polished default-DM workspace and student picker. The docs say Enter sends, but code handles Enter-to-send for group conversations only; the DM composer uses a textarea and **Send**. `docs/COMMUNITIES_API.md` and `docs/ARCHITECTURE.md` describe an earlier community scope; current code includes group routes and Stream-backed group channels.
