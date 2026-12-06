import { Types } from "mongoose";
import { COMMUNITY_STATUS } from "../../constants/community.js";
import { GROUP_STATUS, GROUP_TYPES } from "../../constants/community-group.js";
import { ACTIVE_MEMBERSHIP_STATUSES } from "../../constants/community-membership.js";
import { Community } from "../../models/community.model.js";
import { CommunityGroup } from "../../models/community-group.model.js";
import { CommunityMember } from "../../models/community-member.model.js";
import { experimentalPermissions } from "./access.js";
import type { ExperimentalPage } from "./contracts.js";

function paginate<T extends { id: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items[items.length - 1]?.id ?? null : null };
}

export async function listExperimentalCommunities(userId: string, { after, limit = 25 }: ExperimentalPage) {
  const rows = await CommunityMember.aggregate<{
    communityId: Types.ObjectId;
    role: string;
    status: string;
    community: { name: string; category: string; visibility: string; owner: Types.ObjectId };
  }>([
    { $match: {
      userId: new Types.ObjectId(userId),
      status: { $in: ACTIVE_MEMBERSHIP_STATUSES },
      ...(after && { communityId: { $gt: new Types.ObjectId(after) } })
    } },
    { $sort: { communityId: 1 } },
    { $lookup: {
      from: Community.collection.name,
      localField: "communityId",
      foreignField: "_id",
      pipeline: [
        { $match: { status: COMMUNITY_STATUS.ACTIVE, isDeleted: false } },
        { $project: { name: 1, category: 1, visibility: 1, owner: 1 } }
      ],
      as: "community"
    } },
    { $unwind: "$community" },
    { $limit: limit + 1 },
    { $project: { communityId: 1, role: 1, status: 1, community: 1 } }
  ]).exec();

  return paginate(rows.map(({ community, communityId, role, status }) => ({
    id: String(communityId),
    name: community.name,
    category: community.category,
    visibility: community.visibility,
    membershipRole: role,
    permissions: experimentalPermissions(userId, String(community.owner), { role, status })
  })), limit);
}

export async function listExperimentalGroups(communityId: string, { after, limit = 25 }: ExperimentalPage) {
  const rows = await CommunityGroup.find({
    communityId,
    status: GROUP_STATUS.ACTIVE,
    isDeleted: false,
    isAnnouncement: { $ne: true },
    type: { $ne: GROUP_TYPES.ANNOUNCEMENT },
    ...(after && { _id: { $gt: after } })
  }).select("name description type").sort({ _id: 1 }).limit(limit + 1).lean().exec();

  return paginate(rows.map((group) => ({
    id: String(group._id),
    name: group.name,
    description: group.description,
    type: group.type
  })), limit);
}
