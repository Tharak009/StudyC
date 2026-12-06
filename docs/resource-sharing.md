# Resource Sharing Module

## Overview

The Resource Sharing module allows community members to upload, organize, search, download, and share academic resources. The platform-wide Academic Vault also accepts eligible authenticated contributors without community membership. Contribution permissions are separate from resource visibility.

## Academic Vault designation

`POST /api/resources` and the existing `campus-vault` resource route address the platform-wide Academic Vault. With `ACADEMIC_VAULT_COMMUNITY_ID` unset, those routes publish resources without a community reference. To attach the Vault to an existing community, set `ACADEMIC_VAULT_COMMUNITY_ID` on the server to the verified ID of the existing seeded `campus-vault` community. The binding must resolve to an active, undeleted `campus-vault` record with `PUBLIC` visibility. The existing seeded slug is not sufficient on its own because ordinary community names can generate that slug. Community names, tags, and public visibility grant no exemption to a community record. An invalid configured binding fails closed for Vault contributions. The correction creates no community and assigns no new IDs.

The existing JWT middleware loads the account from MongoDB and requires it to be active. The configured Vault also honors banned and suspended memberships where present. For named communities, the resource service requires a current `ACTIVE` or `MUTED` membership, including for public, private, and invite-only communities. The existing resource policy counts `MUTED` as active membership. Leaving, removal, pending or invited membership, suspension, and bans deny contribution. An archived, deleted, or missing community is unavailable. Global roles alone grant no contribution rights. Resource replacement and metadata edits remain uploader-only and require current destination access. The existing delete authority covers the uploader, platform administrators, and active scoped owners or moderators in ordinary communities. Open contribution gives no administrative rights.

---

## Backend Architecture

### Files

| Layer | File |
|-------|------|
| Constants | `backend/src/constants/resource.ts` |
| Model | `backend/src/models/resource.model.ts` |
| Repository | `backend/src/repositories/resource.repository.ts` |
| Service | `backend/src/services/resource.service.ts` |
| Controller | `backend/src/controllers/resource.controller.ts` |
| Validator | `backend/src/validators/resource.validator.ts` |
| Routes | `backend/src/routes/resource.routes.ts` |

### Database Schema

| Field | Type | Description |
|-------|------|-------------|
| `title` | String (max 200) | Resource name |
| `description` | String (max 2000) | Resource description |
| `fileName` | String | Original file name |
| `fileUrl` | String | Storage URL |
| `fileSize` | Number | Bytes |
| `fileType` | String | MIME type |
| `category` | Enum | NOTES, ASSIGNMENTS, PREVIOUS_PAPERS, PPTS, LAB_RECORDS, QUESTION_BANKS, OTHER |
| `tags` | String[] | Max 10 tags |
| `uploadedBy` | ObjectId → User | Uploader |
| `communityId` | ObjectId → Community | Parent community |
| `downloadCount` | Number | Auto-tracked |
| `visibility` | Enum | COMMUNITY, PUBLIC |

Indexes include text search on title/description/tags, compound indexes on category+communityId, communityId+createdAt, communityId+downloadCount and uploadedBy+createdAt, and a file URL index for existing local file lookups.

---

## REST API

All endpoints require `Authorization: Bearer <token>` header.

### Community-scoped

#### `GET /api/communities/:communityId/resources`

List resources in a community. Query params:

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `page` | number | 1 | Page |
| `limit` | number | 20 | Per page (max 50) |
| `search` | string | — | Keyword search (title, description, tags) |
| `category` | enum | — | Filter by category |
| `tag` | string | — | Filter by tag |
| `sort` | recent/downloads/name | recent | Sort order |

#### `POST /api/communities/:communityId/resources`

Upload a resource. Accepts `multipart/form-data`.

| Field | Type | Required |
|-------|------|----------|
| `file` | File | Yes |
| `title` | string | Yes |
| `description` | string | No |
| `category` | enum | Yes |
| `tags` | string[] | No |
| `visibility` | enum | No (default: COMMUNITY) |

### Global

#### `GET /api/resources/:resourceId`

Get resource details using the visibility policy below. `GET /api/resources` is authenticated discovery of platform/Vault resources and explicitly `PUBLIC` resources in available communities. Ordinary community browsing uses the scoped listing endpoint and requires membership. Pagination and counts use the same discovery filter.

#### `PUT /api/resources/:resourceId`

Update resource. Only uploader can edit. Accepts `multipart/form-data`.

#### `DELETE /api/resources/:resourceId`

Delete a resource as its uploader, a platform administrator, or an active scoped owner/moderator of its ordinary community.

#### `POST /api/resources/:resourceId/download`

Track a download after the same read authorization used for details. To open files use `GET /api/resources/:resourceId/download-url` or `GET /api/resources/:resourceId/preview-url`.

---

## Visibility and file access

| Resource | Who can discover or read it |
|---|---|
| `COMMUNITY` resource in an ordinary community | Eligible authenticated members of the current available community. The generic listing excludes it. |
| `PUBLIC` resource in an available community | Eligible authenticated users can discover it and request details, preview, download, or submit a rating. Explicitly public resource visibility is distinct from member-only community browsing. |
| Platform or designated Vault resource | Eligible authenticated users under the Vault access rules above. The unscoped platform Vault has no community membership requirement. |
| Resource with a deleted, missing, or archived parent | Excluded from generic discovery and unavailable through the read endpoints. |

Download and preview APIs issue short-lived, resource-scoped links for local files and converted previews. Local links expire after ten minutes and recheck account and resource access on GET or HEAD, including range requests. Normal resource paths and multipart staging paths reject unauthenticated raw access. The resource UI obtains an authorized link before opening a file. Generic public file hosts, externally hosted links, and already issued cloud presigned URLs remain governed by their own access and expiration rules. A transfer already started or a previously copied file cannot be recalled. Duplicate-file responses include metadata only if the caller can read the existing resource.

## Multipart sessions and revocation

Initiate through `POST /api/resources/upload/initiate` or `POST /api/communities/:communityId/resources/upload/initiate`. The API validates metadata, authorizes the destination before storage initiation, and records the resolved community ID with the session owner. Part URLs and local part writes recheck current destination access, ownership, status, and expiry. Cloud part URLs already issued by the provider can outlive a membership change until their own expiry.

`POST /api/resources/upload/:sessionId/complete` checks the current destination and account, verifies ownership, active status, expiry, and the complete part list, and claims the session for one finalizer. Before publishing metadata it checks the account, membership, and community again after storage finalization. Pre-finalization denial leaves the owner able to cancel staged bytes through the existing abort route while the session remains available. A denial detected after storage finalization prevents publication and attempts to delete that session's newly finalized object. Uncertain storage failures can leave a session in `COMPLETING` until expiry. Existing storage lifecycle or operator reconciliation is needed for abandoned bytes that outlive session metadata.

Community/account reads, object storage, and resource persistence are separate operations. A permission change after the final check can race with publication. Existing resources and memberships were preserved. Audit historical uploads created under the old exemption, especially `PUBLIC` flags, stale parent references, legacy file paths or shared storage URLs, and abandoned multipart objects. This correction makes no bulk visibility or ownership changes.

---

## File Storage

- Namespace: `resources`
- Supported types: PDF, PPT, PPTX, DOC, DOCX, ZIP, JPG, PNG
- Max file size: 50 MB
- Direct upload uses the existing resource storage provider and the `resources` namespace. Smart upload uses existing local or cloud multipart storage under its authorized destination, with the current 1 GB metadata limit.

---

## Frontend

### Pages

| Route | Page | Description |
|-------|------|-------------|
| `/communities/:id/resources` | CommunityResourcesPage | Grid view with search, filters, sort |
| `/communities/:id/resources/upload` | UploadResourcePage | Upload form (also used for edit with `?edit=:id`) |
| `/communities/:id/resources/:resourceId` | ResourceDetailsPage | Detail view with download, edit, delete |

### Components

| Component | Location |
|-----------|----------|
| `ResourceCard` | `web/src/components/resource-card.tsx` |
| `ResourceGrid` | `web/src/components/resource-grid.tsx` |
| `UploadForm` | `web/src/components/upload-form.tsx` |
| `SearchBar` | `web/src/components/search-bar.tsx` |
| `CategoryFilter` | `web/src/components/category-filter.tsx` |
| `TagFilter` | `web/src/components/tag-filter.tsx` |
| `DownloadButton` | `web/src/components/download-button.tsx` |

---

## Future Extension Points

No schema redesign needed for:

- **Comments**: Add `comments: [{ userId, content, createdAt }]` to resource document
- **Ratings**: Add `ratings: [{ userId, score }]` and `averageRating` to resource document
- **Bookmarks**: Create a lightweight `Bookmark { userId, resourceId }` collection
- **Recommendations**: Algorithm can query by tags/category/community
