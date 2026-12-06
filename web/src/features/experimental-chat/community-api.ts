import { apiClient } from "../../api/client";
import type { ApiResponse } from "../../types/auth";

export interface GroupAccess {
  membershipRole: string;
  permissions: { canRead: boolean; canPost: boolean; canModerate: boolean };
}

export interface ExperimentalCommunity extends GroupAccess {
  id: string;
  name: string;
  category: string;
  visibility: string;
}

export interface ExperimentalGroup {
  id: string;
  name: string;
  description: string;
  type: string;
}

interface GroupConversation extends GroupAccess {
  id: string;
  type: "GROUP";
  writesAvailable: boolean;
}

interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

const prefix = "/api/experimental-chat/v1/communities";
export const experimentalKeys = (accountId: string) => ["experimental-chat", "communities", accountId] as const;

async function read<T>(url: string, signal: AbortSignal, after?: string) {
  const response = await apiClient.get<ApiResponse<T>>(url, { signal, params: after ? { after } : undefined });
  return response.data.data;
}

export const experimentalCommunityApi = {
  communities: (signal: AbortSignal, after?: string) => read<Page<ExperimentalCommunity>>(prefix, signal, after),
  groups: (communityId: string, signal: AbortSignal, after?: string) =>
    read<Page<ExperimentalGroup>>(`${prefix}/${communityId}/groups`, signal, after),
  access: (communityId: string, groupId: string, signal: AbortSignal) =>
    read<GroupAccess>(`${prefix}/${communityId}/groups/${groupId}/access`, signal),
  async openConversation(communityId: string, groupId: string, signal: AbortSignal) {
    const response = await apiClient.post<ApiResponse<GroupConversation>>(
      `${prefix}/${communityId}/groups/${groupId}/conversation`, {}, { signal }
    );
    return response.data.data;
  }
};
