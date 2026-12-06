# StudyConnect Communities API

All community routes require `Authorization: Bearer <accessToken>`.

## Community Documents

`communities`

- `name`: unique, 3-50 characters
- `slug`: generated from name and kept unique
- `description`: max 1000 characters
- `bannerImage`: optional uploaded image URL
- `category`: one approved academic category
- `tags`: up to 10 normalized tags
- `visibility`: `public` or `private`
- `owner`: user reference
- `moderators`: user references
- `memberCount`: denormalized membership count
- `extensionPoints`: reserved flags for future chat, resources, and notifications

`communitymembers`

- `communityId`: community reference
- `userId`: user reference
- `role`: `OWNER`, `MODERATOR`, or `MEMBER`
- `joinedAt`: membership creation date

## Endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/api/communities` | Create a community and owner membership |
| `GET` | `/api/communities` | List communities with `search`, `category`, `page`, and `limit` |
| `GET` | `/api/communities/:id` | View community details |
| `PUT` | `/api/communities/:id` | Owner-only community update |
| `DELETE` | `/api/communities/:id` | Owner-only community deletion |
| `POST` | `/api/communities/:id/join` | Join as a member |
| `POST` | `/api/communities/:id/leave` | Leave as a non-owner member |
| `GET` | `/api/communities/:id/members` | View members as a member |
| `DELETE` | `/api/communities/:id/members/:userId` | Owner/moderator member removal |
| `POST` | `/api/communities/:id/moderators` | Owner-only moderator promotion |
| `DELETE` | `/api/communities/:id/moderators/:userId` | Owner-only moderator demotion |
| `GET` | `/api/communities/:id/academic-policy` | Read member-safe academic policy information |
| `GET` | `/api/communities/:id/academic-moderation-settings` | Read settings as a community manager or platform admin |
| `PATCH` | `/api/communities/:id/academic-moderation-settings` | Update settings as a community manager or platform admin |

## Academic Moderation Settings (Phase 2)

`academicModeration` is an optional embedded field on the existing community document. Missing configuration is treated as disabled and does not require a migration.

The member-safe policy endpoint is available to active community members, the community owner, and platform administrators. It returns only the title, default explanation, enabled state, subject, and permitted topics. The general community details response omits the administrative settings object.

The settings read/update endpoints are restricted to the community owner, an active community `OWNER` or `MODERATOR`, or a global `ADMIN`. A community manager's access is scoped to that community. Global `MODERATOR` and `COMMUNITY_ADMIN` roles do not grant cross-community settings access.

Updates accept only these fields: `enabled` (boolean), `subject` (1–120 characters), and `permittedTopics` (up to 20 unique topics, 1–60 characters each). Topics are trimmed and case-insensitively deduplicated. Unrecognized fields are rejected. This settings API does not itself classify or block messages.

## Multipart Uploads

Create and update accept `multipart/form-data` with optional `bannerImage`.

Required create fields:

- `name`
- `category`
- `visibility`
- `tags`

Optional create fields:

- `description`
- `bannerImage`

## Authorization

- `OWNER`: edit/delete community, add/remove moderators, remove members.
- `MODERATOR`: view members and remove members.
- `MEMBER`: view, join, leave, and view members.

Owners cannot leave their own community. They must delete it or future ownership-transfer tooling must be added first.
