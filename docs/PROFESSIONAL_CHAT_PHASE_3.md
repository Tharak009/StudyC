# Professional chat Phase 3 | Communities and discussion groups

Open `/experimental/chat/new` with an eligible account and choose **Communities**. `CommunityWorkspace` owns community selection and name filtering. The selected community's group list maintains its own selection and filter. Both lists use the same search control and selected-row styling as the DM inbox, with accessible names, focus states, category and visibility labels, and community or group icon fallbacks.

## Navigation and details

- **Desktop and tablet** show the sidebar beside the conversation. **Back to communities** browses communities while the current conversation remains open. Returning to the same community restores the existing group list and filter. Selecting a different community opens its group list and closes the previous conversation.
- **Mobile** shows the community list, group list, and conversation as successive views. **Back to groups** returns to the filtered group list. **Back to communities** steps back to the first list. Opening another group or leaving a conversation follows the existing composer lifecycle. Committed messages remain available through history.
- Filters cover loaded names only, and **More communities** and **More groups** retain the existing cursor pagination. Group list rows include description previews and read-only membership indicators. The discovery payload has no image fields, so rows use icons.
- The conversation header shows the group and community, current role, posting status, and description when supplied. Details show type, visibility, role, and read, posting, and moderation permissions. Details open beside the conversation on wide screens and in the existing keyboard-operable dialog on narrower screens.
- The mobile workspace responds to changes reported by the browser's visual viewport. The timeline and composer can scroll independently as available height shrinks.

## API and access boundaries

The UI reuses the existing experimental routes. Community and group lists use the current cursors. The access check precedes opening a conversation.

| Action | Existing endpoint |
| --- | --- |
| List accessible communities | `GET /api/experimental-chat/v1/communities` |
| List discussion groups | `GET /api/experimental-chat/v1/communities/:communityId/groups` |
| Check current group access | `GET /api/experimental-chat/v1/communities/:communityId/groups/:groupId/access` |
| Open the canonical group conversation | `POST /api/experimental-chat/v1/communities/:communityId/groups/:groupId/conversation` |

The shared account-gated socket handles permission updates and conversation subscriptions. A revoked group loses its row and protected conversation, and any open request is cancelled. Unmounting the conversation aborts history requests and releases its zero-retention queries and attachment views. Membership loss can also remove a community from the discovery list. Account switches reset the workspace under the existing account boundary.

Muted members can read history but have no composer. The shared conversation displays moderation actions according to the current group's permissions. The server continues to scope moderation, attachment downloads, and all reads and writes. Experimental discovery excludes inaccessible, archived, deleted, and announcement groups under its existing rules.

## Message and policy behavior

The same `ConversationView` handles sender identities, text, replies, threads, edits, deletion, reactions, typing, read positions, attachment uploads and downloads, voice notes, and mutation recovery. Academic policy decisions still come from the server. Accepted messages follow the normal save flow. A blocked or unavailable-policy result preserves the draft and displays the existing failure. The academic check applies to message text and captions.

## Verification

The browser fixture uses synthetic accounts and a disposable local MongoDB replica set. The Phase 3 case covers filtering, archived group exclusion, group roles, a long group name, desktop details, tablet Escape and focus restoration, a 390 px viewport, threads, the two-step back path, a blocked draft, muting, and removal. The component test also checks that a late history result cannot restore a revoked group.

Physical mobile devices and native on-screen keyboards require separate checks. This remains the gated experimental workspace. Phase 1 and Phase 2 guides document the shared browser and test commands.

The component suites passed 45 tests. The experimental community, group messaging, direct messaging, and namespace suites passed 72 tests. Both production builds passed. Vite emitted its existing large bundle advisory. Targeted lint and whitespace checks passed. The prior unrelated `app.tsx` lint findings remain documented in the Phase 1 guide.

Chrome 157.0.8103.79 passed all 10 browser cases. A final run against the rebuilt fixture passed the three selected professional workspace cases, including switching from tablet browsing to mobile back navigation. Seven unrelated cases were filtered out. The recorder captured [desktop](../backend/.test-tmp/studyconnect-group-desktop.png) and [mobile](../backend/.test-tmp/studyconnect-group-mobile.png) screenshots with `EXPERIMENTAL_CHAT_GROUP_CAPTURE=true`.

Edge 158.0.4370.33 is **NOT VERIFIED**. In a separate `about:blank` launch probe with a fresh workspace-local profile, Edge exited with code 0 before DevTools initialized. The browser suite reproduced the same startup failure. No application page loaded. Vitest reported 10 skipped tests, a failed suite, and a teardown timeout. The startup probe did not use the application or a database.
