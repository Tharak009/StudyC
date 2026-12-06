import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronRight, Hash, UsersRound } from "lucide-react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import type { Socket } from "socket.io-client";
import { Button } from "../../components/ui/button";
import { experimentalCommunityApi, experimentalKeys, type ExperimentalCommunity, type ExperimentalGroup } from "./community-api";
import { ChatDrafts } from "./chat-drafts";
import { ConversationView } from "./ConversationView";
import { directErrorCode } from "./direct-api";
import { ChatListSearch, ChatState, ChatWorkspaceLayout } from "./ChatWorkspaceLayout";

function isDenied(error: unknown) {
  return isAxiosError(error) && (error.response?.status === 403 || error.response?.status === 404);
}

function label(value: string) {
  return value.toLowerCase().replace(/[_-]+/g, " ").replace(/(^|\s)\S/g, (letter) => letter.toUpperCase());
}

function matches(value: string, filter: string) {
  return value.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase());
}

function GroupWorkspace({ accountId, community, group, socket, professional, onAccessLost }: {
  accountId: string;
  community: ExperimentalCommunity;
  group: ExperimentalGroup;
  socket?: Socket;
  professional?: boolean;
  onAccessLost?: (id: string) => void;
}) {
  const [subscription, setSubscription] = useState<"idle" | "checking" | "ready" | "error" | "denied">("idle");
  const [attempt, setAttempt] = useState(0);
  const queryClient = useQueryClient();
  const communityId = community.id;
  const groupId = group.id;
  const draftKey = `group/${communityId}/${groupId}`;
  const drafts = useContext(ChatDrafts);
  const access = useQuery({
    queryKey: [...experimentalKeys(accountId), communityId, groupId, "access"],
    queryFn: ({ signal }) => experimentalCommunityApi.access(communityId, groupId, signal),
    retry: false,
    gcTime: 0
  });
  const canRead = access.isSuccess && access.data.permissions.canRead;
  const deniedAccess = subscription === "denied" || isDenied(access.error) || (access.isSuccess && !canRead);
  const conversation = useQuery({
    queryKey: [...experimentalKeys(accountId), communityId, groupId, "conversation"],
    queryFn: ({ signal }) => experimentalCommunityApi.openConversation(communityId, groupId, signal),
    enabled: canRead && !deniedAccess,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  });
  const denied = deniedAccess || isDenied(conversation.error);
  const revoke = useCallback(() => {
    drafts?.delete(draftKey);
    setSubscription("denied");
    void queryClient.cancelQueries({ queryKey: [...experimentalKeys(accountId), communityId, groupId, "conversation"] });
    onAccessLost?.(groupId);
  }, [accountId, communityId, draftKey, drafts, groupId, onAccessLost, queryClient]);

  useEffect(() => {
    if (!socket || !canRead || denied) return;
    const target = { communityId, groupId };
    let current = true;
    let revision = 0;
    const refreshPermissions = () => { void queryClient.invalidateQueries({ queryKey: experimentalKeys(accountId) }); };
    const onChange = (event: { communityId: string; groupId: string; allowed: boolean }) => {
      if (event.communityId !== communityId || event.groupId !== groupId) return;
      if (!event.allowed) {
        revision++;
        revoke();
      }
      refreshPermissions();
    };
    socket.on("group:access-changed", onChange);
    setSubscription("checking");
    const initialRevision = revision;
    void socket.timeout(5_000).emitWithAck("group:subscribe", target)
      .then((result: { ok: boolean; code?: string }) => {
        if (!current || revision !== initialRevision) return;
        if (result.ok) setSubscription("ready");
        else if (result.code === "ACCESS_DENIED") {
          revoke();
          refreshPermissions();
        } else setSubscription("error");
      })
      .catch(() => { if (current && revision === initialRevision) setSubscription("error"); });
    return () => {
      current = false;
      socket.off("group:access-changed", onChange);
      if (socket.connected) socket.emit("group:unsubscribe", target);
    };
  }, [accountId, attempt, canRead, communityId, denied, groupId, queryClient, revoke, socket]);

  useEffect(() => {
    if (denied) revoke();
  }, [denied, revoke]);

  if (denied) {
    return professional ? <ChatState title="Group unavailable"><p>This group is no longer available to your account.</p></ChatState>
      : <p role="status">This group is no longer available to your account.</p>;
  }
  if (access.isPending) return professional ? <ChatState title="Checking group access…" busy /> : <p role="status">Checking group access…</p>;
  if (access.isError) return professional
    ? <ChatState title="Could not verify group access."><Button variant="outline" size="sm" onClick={() => void access.refetch()}>Retry access</Button></ChatState>
    : (
    <div role="status" className="space-y-2">
      <p>Could not verify group access.</p>
      <Button variant="outline" size="sm" onClick={() => void access.refetch()}>Retry access</Button>
    </div>
  );

  if (professional) {
    if (conversation.isPending) return <ChatState title="Opening group conversation…" busy />;
    if (conversation.isError) return <ChatState title="Could not open the group conversation.">
      {directErrorCode(conversation.error) === "DIRECT_TRANSACTIONS_REQUIRED" && <p>Group messaging requires MongoDB transaction support.</p>}
      <Button variant="outline" size="sm" onClick={() => void conversation.refetch()}>Retry conversation</Button>
    </ChatState>;
    const posting = !access.data.permissions.canPost ? "Read-only" : conversation.data.writesAvailable ? "Allowed" : "Unavailable";
    const role = label(access.data.membershipRole);
    return <ConversationView key={conversation.data.id} accountId={accountId} conversationId={conversation.data.id} onAccessLost={revoke} draftKey={draftKey}
      writesAvailable={conversation.data.writesAvailable} socket={socket}
      group={{ canPost: access.data.permissions.canPost, canModerate: access.data.permissions.canModerate,
        refreshAccess: () => void access.refetch() }}
      details={{ name: group.name, context: community.name, description: group.description,
        headerMeta: `${role} · ${posting === "Allowed" ? "Can post" : posting === "Read-only" ? "Read-only" : "Posting unavailable"}`,
        facts: [
          { label: "Group type", value: label(group.type) },
          { label: "Community visibility", value: label(community.visibility) },
          { label: "Membership", value: role },
          { label: "Read access", value: "Allowed" },
          { label: "Posting", value: posting },
          { label: "Moderation", value: access.data.permissions.canModerate ? "Allowed" : "Unavailable" }
        ],
        notice: socket && subscription === "error" ? <div className="chat-notice" role="status">
          Group updates could not connect. <Button variant="link" size="sm" onClick={() => setAttempt((value) => value + 1)}>Retry subscription</Button>
        </div> : undefined }} />;
  }

  return (
    <div className="min-w-0 space-y-3 break-words">
      <p className="text-sm text-muted-foreground">{community.name}</p>
      <h2 className="text-xl font-semibold">{group.name}</h2>
      {group.description && <p className="text-sm text-muted-foreground">{group.description}</p>}
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        <div><dt className="text-muted-foreground">Membership</dt><dd>{access.data.membershipRole}</dd></div>
        <div><dt className="text-muted-foreground">Read access</dt><dd>Allowed</dd></div>
        <div><dt className="text-muted-foreground">Posting</dt><dd>{access.data.permissions.canPost ? "Allowed" : "Read-only"}</dd></div>
        <div><dt className="text-muted-foreground">Moderation</dt><dd>{access.data.permissions.canModerate ? "Allowed" : "Unavailable"}</dd></div>
      </dl>
      <p role="status" className="text-sm">
        Group subscription: {!socket ? "Disconnected" : subscription === "ready" ? "Connected"
          : subscription === "error" ? "Could not subscribe" : "Connecting"}
      </p>
      {socket && subscription === "error" && (
        <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>Retry subscription</Button>
      )}
      <div className="border-t border-border pt-3">
        {conversation.isPending ? <p role="status">Opening group conversation…</p> : conversation.isError ? (
          <div role="status" className="space-y-2">
            <p>{directErrorCode(conversation.error) === "DIRECT_TRANSACTIONS_REQUIRED"
              ? "Group messaging requires MongoDB transaction support." : "Could not open the group conversation."}</p>
            <Button variant="outline" size="sm" onClick={() => void conversation.refetch()}>Retry conversation</Button>
          </div>
        ) : (
          <>
            {!conversation.data.writesAvailable && <p className="text-sm text-muted-foreground">Messaging writes are unavailable. The backend needs MongoDB transaction support.</p>}
            <ConversationView key={conversation.data.id} accountId={accountId} conversationId={conversation.data.id}
              writesAvailable={conversation.data.writesAvailable} socket={socket}
              group={{ canPost: access.data.permissions.canPost, canModerate: access.data.permissions.canModerate,
                refreshAccess: () => void access.refetch() }} />
          </>
        )}
      </div>
    </div>
  );
}

function CommunityGroups({ accountId, community, socket, navigation, communityList, browsingCommunities, onBrowse }: {
  accountId: string;
  community: ExperimentalCommunity;
  socket?: Socket;
  navigation?: ReactNode;
  communityList?: ReactNode;
  browsingCommunities?: boolean;
  onBrowse?: (showCommunities: boolean) => void;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const [filter, setFilter] = useState("");
  const [revoked, setRevoked] = useState<string[]>([]);
  const groupHeading = useRef<HTMLHeadingElement>(null);
  const hideGroup = useCallback((id: string) => setRevoked((items) => items.includes(id) ? items : [...items, id]), []);
  const professional = Boolean(navigation);
  useEffect(() => {
    if (professional && !browsingCommunities) groupHeading.current?.focus();
  }, [professional, browsingCommunities]);
  const groups = useInfiniteQuery({
    queryKey: [...experimentalKeys(accountId), community.id, "groups"],
    queryFn: ({ signal, pageParam }) => experimentalCommunityApi.groups(community.id, signal, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
    gcTime: 0
  });
  const items = groups.data?.pages.flatMap((page) => page.items) ?? [];
  const selected = items.find(({ id }) => id === selectedId);
  const visible = navigation ? items.filter((group) => !revoked.includes(group.id)) : items;
  const filtered = navigation ? visible.filter((group) => matches(group.name, filter)) : visible;

  const list = (
      <nav aria-label="Discussion groups" className={navigation ? "chat-list" : "min-w-0 space-y-3 rounded-xl border border-border p-4"}>
        {navigation && <div className="chat-community-intro">
          <Button variant="ghost" size="sm" onClick={() => onBrowse?.(true)}><ArrowLeft aria-hidden="true" /> Back to communities</Button>
          {!isDenied(groups.error) && <p title={community.name}>{community.name}</p>}
        </div>}
        <h2 ref={groupHeading} tabIndex={navigation ? -1 : undefined} className="font-semibold">Discussion groups</h2>
        {navigation && !isDenied(groups.error) && <ChatListSearch label="Search groups" value={filter} onChange={setFilter} />}
        {groups.isPending ? <p role="status">Loading groups…</p> : groups.isError ? (
          <p role="status">{isDenied(groups.error) ? "This community is no longer available to your account." : "Could not load groups."}</p>
        ) : (
          <>
            {!community.permissions.canPost && <p className="text-sm text-muted-foreground">Read-only membership</p>}
            {!visible.length && <p role="status">No discussion groups available.</p>}
            {visible.length > 0 && !filtered.length && <p role="status" className="text-sm text-muted-foreground">
              No matching groups{groups.hasNextPage ? " in the loaded groups" : ""}.
            </p>}
            <ul className="space-y-1">
              {filtered.map((group) => (
                <li key={group.id}>
                  <Button variant={selectedId === group.id ? "secondary" : "ghost"} aria-pressed={selectedId === group.id}
                    className={navigation ? "chat-list-item chat-community-row" : "h-auto w-full justify-start whitespace-normal break-words text-left"}
                    onClick={() => setSelectedId(group.id)}>
                    {navigation ? <>
                      <span className="chat-directory-icon"><Hash aria-hidden="true" /></span>
                      <span className="chat-list-copy">
                        <span className="chat-directory-name">{group.name}</span>
                        {group.description && <span className="truncate text-xs text-muted-foreground">{group.description}</span>}
                        {!community.permissions.canPost && <span className="text-xs text-muted-foreground">Read-only</span>}
                      </span>
                    </> : group.name}
                  </Button>
                </li>
              ))}
            </ul>
            {groups.hasNextPage && <Button variant="outline" size="sm" disabled={groups.isFetching} onClick={() => void groups.fetchNextPage()}>More groups</Button>}
          </>
        )}
        {groups.isError && !isDenied(groups.error) && <Button variant="outline" size="sm" onClick={() => void groups.refetch()}>Retry groups</Button>}
      </nav>
  );
  const content = !groups.isError && selected && !revoked.includes(selected.id) ? <GroupWorkspace key={selected.id} accountId={accountId}
    community={community} group={selected} socket={socket} professional={Boolean(navigation)} onAccessLost={navigation ? hideGroup : undefined} />
    : navigation ? <ChatState title={selectedId ? "Group unavailable" : "Select a discussion group"} />
      : <p className="text-sm text-muted-foreground">{selectedId ? "The selected group is unavailable." : "Select a discussion group."}</p>;
  if (navigation) return <ChatWorkspaceLayout navigation={navigation} sidebar={browsingCommunities ? communityList : list}
    onBack={selectedId ? () => { setSelectedId(undefined); onBrowse?.(false); } : undefined} backLabel="Back to groups">{content}</ChatWorkspaceLayout>;
  return (
    <>
      {list}
      <section aria-label="Group workspace" className="min-w-0 rounded-xl border border-border p-4">
        {content}
      </section>
    </>
  );
}

export function CommunityWorkspace({ accountId, socket, navigation }: { accountId: string; socket?: Socket; navigation?: ReactNode }) {
  const [selectedId, setSelectedId] = useState<string>();
  const [filter, setFilter] = useState("");
  const [browsing, setBrowsing] = useState(true);
  const communityHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (browsing && selectedId) communityHeading.current?.focus();
  }, [browsing, selectedId]);
  const communities = useInfiniteQuery({
    queryKey: experimentalKeys(accountId),
    queryFn: ({ signal, pageParam }) => experimentalCommunityApi.communities(signal, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
    gcTime: 0
  });
  const items = communities.data?.pages.flatMap((page) => page.items) ?? [];
  const selected = items.find(({ id }) => id === selectedId);
  const filtered = navigation ? items.filter((community) => matches(community.name, filter)) : items;

  const list = (
      <nav aria-label="Your communities" className={navigation ? "chat-list" : "min-w-0 space-y-3 rounded-xl border border-border p-4"}>
        <h2 ref={communityHeading} tabIndex={navigation ? -1 : undefined} className="font-semibold">{navigation ? "Communities" : "Your communities"}</h2>
        {navigation && <ChatListSearch label="Search communities" value={filter} onChange={setFilter} />}
        {communities.isPending ? <p role="status">Loading communities…</p> : communities.isError ? (
          <>
            <p role="status">{isDenied(communities.error) ? "Experimental community access is unavailable." : "Could not load communities."}</p>
            {!isDenied(communities.error) && <Button variant="outline" size="sm" onClick={() => void communities.refetch()}>Retry communities</Button>}
          </>
        ) : (
          <>
            {!items.length && <p role="status">No accessible communities.</p>}
            {items.length > 0 && !filtered.length && <p role="status" className="text-sm text-muted-foreground">
              No matching communities{communities.hasNextPage ? " in the loaded communities" : ""}.
            </p>}
            <ul className="space-y-1">
              {filtered.map((community) => (
                <li key={community.id}>
                  <Button variant={selectedId === community.id ? "secondary" : "ghost"} aria-pressed={selectedId === community.id}
                    className={navigation ? "chat-list-item chat-community-row" : "h-auto w-full flex-col items-start gap-0 whitespace-normal break-words text-left"}
                    onClick={() => { setSelectedId(community.id); setBrowsing(false); }}>
                    {navigation ? <>
                      <span className="chat-directory-icon"><UsersRound aria-hidden="true" /></span>
                      <span className="chat-list-copy">
                        <span className="chat-directory-name">{community.name}</span>
                        <span className="truncate text-xs text-muted-foreground">{label(community.category)} · {label(community.visibility)}</span>
                        <span className="text-xs text-muted-foreground">
                          {label(community.membershipRole)}{!community.permissions.canPost && " · Read-only"}
                        </span>
                      </span>
                      <ChevronRight aria-hidden="true" />
                    </> : <>
                      <span>{community.name}</span>
                      <span className="text-xs text-muted-foreground">{community.category} · {community.visibility}</span>
                    </>}
                  </Button>
                </li>
              ))}
            </ul>
            {communities.hasNextPage && <Button variant="outline" size="sm" disabled={communities.isFetching} onClick={() => void communities.fetchNextPage()}>More communities</Button>}
          </>
        )}
      </nav>
  );
  if (navigation) return !communities.isError && selected
    ? <CommunityGroups key={selected.id} accountId={accountId} community={selected} socket={socket} navigation={navigation}
      communityList={list} browsingCommunities={browsing} onBrowse={setBrowsing} />
    : <ChatWorkspaceLayout navigation={navigation} sidebar={list}>
      <ChatState title={selectedId ? "Community unavailable" : "Choose a community"}>
        <p>{selectedId ? "Choose another community from the sidebar." : "Open a community to browse its discussion groups."}</p>
      </ChatState>
    </ChatWorkspaceLayout>;
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,2fr)]">
      {list}
      {!communities.isError && selected ? <CommunityGroups key={selected.id} accountId={accountId} community={selected} socket={socket} />
        : <p className="text-sm text-muted-foreground">{selectedId ? "The selected community is unavailable." : "Select a community to view its groups."}</p>}
    </div>
  );
}
