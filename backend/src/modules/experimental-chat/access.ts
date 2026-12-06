import { COMMUNITY_STATUS } from "../../constants/community.js";
import { GROUP_STATUS, GROUP_TYPES } from "../../constants/community-group.js";
import { isActiveMember, MEMBERSHIP_STATUS } from "../../constants/community-membership.js";
import { COMMUNITY_ROLES } from "../../constants/community-roles.js";
import { USER_STATUS } from "../../constants/user-status.js";
import { Community } from "../../models/community.model.js";
import { CommunityGroup } from "../../models/community-group.model.js";
import { blockRepository } from "../../repositories/block.repository.js";
import { communityMemberRepository } from "../../repositories/community-member.repository.js";
import { userRepository } from "../../repositories/user.repository.js";
import { ApiError } from "../../utils/api-error.js";
import { canUseExperimentalChat, isAccountId } from "./gate.js";

export const experimentalAccessDenied = () => new ApiError(403, "Experimental chat access denied", [], "EXPERIMENTAL_ACCESS_DENIED");
const deny = experimentalAccessDenied;

export function experimentalPermissions(userId: string, owner: string, membership: { status: string; role: string }) {
  if (!isActiveMember(membership.status)) throw deny();
  const canPost = membership.status === MEMBERSHIP_STATUS.ACTIVE;
  const canModerate = canPost && (owner === userId.toLowerCase()
    || membership.role === COMMUNITY_ROLES.OWNER
    || membership.role === COMMUNITY_ROLES.MODERATOR);
  return { canRead: true, canPost, canModerate };
}

const lookups = {
  isEligible: canUseExperimentalChat,
  user: (id: string) => userRepository.findById(id),
  group: (id: string) => CommunityGroup.findById(id)
    .select("communityId isDeleted status isAnnouncement type").readConcern("majority").lean().exec(),
  community: (id: string) => Community.findById(id).select("owner isDeleted status").readConcern("majority").lean().exec(),
  membership: (communityId: string, userId: string) => communityMemberRepository.findMembership(communityId, userId),
  isBlocked: (firstId: string, secondId: string) => blockRepository.isBlocked(firstId, secondId)
};

interface AccessLookups {
  isEligible(id: string): boolean;
  user(id: string): Promise<{ status: string } | null>;
  group(id: string): Promise<{
    communityId: { toString(): string };
    isDeleted: boolean;
    status: string;
    isAnnouncement?: boolean;
    type: string;
  } | null>;
  community(id: string): Promise<{ owner: { toString(): string }; isDeleted: boolean; status: string } | null>;
  membership(communityId: string, userId: string): Promise<{ status: string; role: string } | null>;
  isBlocked(firstId: string, secondId: string): Promise<boolean>;
}

export function createExperimentalAccess(deps: AccessLookups = lookups, isEligible = deps.isEligible) {
  async function requireActiveTester(id: string) {
    if (!isAccountId(id) || !isEligible(id)) throw deny();
    const user = await deps.user(id);
    if (user?.status !== USER_STATUS.ACTIVE || !isEligible(id)) throw deny();
  }

  async function requireCommunity(userId: string, communityId: string) {
    if (!isAccountId(communityId)) throw deny();
    const [community, membership] = await Promise.all([
      deps.community(communityId),
      deps.membership(communityId, userId)
    ]);
    if (!community || community.isDeleted || community.status !== COMMUNITY_STATUS.ACTIVE || !membership) throw deny();
    return {
      membershipRole: membership.role,
      permissions: experimentalPermissions(userId, String(community.owner), membership)
    };
  }

  async function requireGroupAccess(userId: string, communityId: string, groupId: string) {
    await requireActiveTester(userId);
    if (!isAccountId(groupId) || !isAccountId(communityId)) throw deny();
    const [group, access] = await Promise.all([
      deps.group(groupId),
      requireCommunity(userId, communityId)
    ]);
    if (!group || String(group.communityId) !== communityId.toLowerCase()
      || group.isDeleted || group.status !== GROUP_STATUS.ACTIVE
      || group.isAnnouncement || group.type === GROUP_TYPES.ANNOUNCEMENT || !isEligible(userId)) throw deny();
    return access;
  }

  return {
    requireCommunity,
    requireGroupAccess,

    async requireGroup(userId: string, communityId: string, groupId: string) {
      return (await requireGroupAccess(userId, communityId, groupId)).permissions;
    },

    async requireDirectPair(userId: string, peerId: string) {
      if (userId.toLowerCase() === peerId.toLowerCase()) throw deny();
      await Promise.all([requireActiveTester(userId), requireActiveTester(peerId)]);
      if (await deps.isBlocked(userId, peerId) || !isEligible(userId) || !isEligible(peerId)) throw deny();
    }
  };
}

export const experimentalChatAccess = createExperimentalAccess();
