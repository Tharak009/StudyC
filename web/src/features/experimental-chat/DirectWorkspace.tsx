import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import type { Socket } from "socket.io-client";
import { Button } from "../../components/ui/button";
import { directApi, directErrorCode, directKeys, isDirectDenied, type DirectConversation } from "./direct-api";
import { Avatar, ConversationView } from "./ConversationView";
import { dateLabel, sendError, useRequestLifetime } from "./conversation-ui";
import { ChatListSearch, ChatState, ChatWorkspaceLayout } from "./ChatWorkspaceLayout";
import { MessageSquarePlus } from "lucide-react";
import { StudentPicker } from "./StudentPicker";

export function DirectWorkspace({ accountId, socket, navigation }: { accountId: string; socket?: Socket; navigation?: ReactNode }) {
  const [selected, setSelected] = useState<DirectConversation>();
  const [peerId, setPeerId] = useState("");
  const [startError, setStartError] = useState("");
  const [starting, setStarting] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [focusComposer, setFocusComposer] = useState(false);
  const newMessage = useRef<HTMLButtonElement>(null);
  const [revoked, setRevoked] = useState<string[]>([]);
  const hideRevoked = useCallback((id: string) => setRevoked((items) => items.includes(id) ? items : [...items, id]), []);
  const busy = useRef(false);
  const lifetime = useRequestLifetime();
  const queryClient = useQueryClient();
  const inboxKey = [...directKeys(accountId), "inbox"] as const;
  const inbox = useInfiniteQuery({
    queryKey: inboxKey,
    queryFn: ({ signal, pageParam }) => directApi.list(signal, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
    gcTime: 0,
    refetchInterval: 15_000
  });
  useEffect(() => {
    if (!socket) return;
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: [...directKeys(accountId), "inbox"] });
    };
    socket.on("inbox:changed", refresh);
    refresh();
    return () => { socket.off("inbox:changed", refresh); };
  }, [accountId, queryClient, socket]);
  const items = [...new Map(inbox.data?.pages.flatMap((page) => page.items.map((item) => [item.id, item] as const))).values()];
  const writesAvailable = inbox.data?.pages[0]?.writesAvailable === true;
  const validPeer = /^[a-f0-9]{24}$/i.test(peerId.trim()) && peerId.trim().toLowerCase() !== accountId.toLowerCase();
  const open = items.find((item) => item.id === selected?.id) ?? selected;

  async function start(target: string, pickerSignal?: AbortSignal) {
    const workspaceSignal = lifetime.current?.signal;
    if (!writesAvailable || busy.current || !workspaceSignal) return;
    const signal = pickerSignal ? AbortSignal.any([workspaceSignal, pickerSignal]) : workspaceSignal;
    if (signal.aborted) return;
    busy.current = true;
    setStarting(true);
    setStartError("");
    try {
      const result = await directApi.start(target, signal);
      if (signal.aborted) return;
      setRevoked((items) => items.filter((id) => id !== result.id));
      setSelected(result);
      if (pickerSignal) {
        setFocusComposer(true);
        setPickerOpen(false);
        setFilter("");
      }
      setPeerId("");
      void queryClient.invalidateQueries({ queryKey: inboxKey });
    } catch (error) {
      if (signal.aborted) return;
      setStartError(directErrorCode(error) === "DIRECT_TRANSACTIONS_REQUIRED" ? sendError(error)
        : "Could not open a conversation with that account.");
    } finally {
      busy.current = false;
      if (!workspaceSignal.aborted) setStarting(false);
    }
  }

  const pending = inbox.isPending;
  const failed = inbox.isError && (isDirectDenied(inbox.error) || !inbox.data);
  const error = (
    <div role="status" className="space-y-2">
      <p>{isDirectDenied(inbox.error) ? "Direct messaging access is unavailable." : "Could not load direct conversations."}</p>
      <Button variant="outline" onClick={() => void inbox.refetch()}>Retry conversations</Button>
    </div>
  );
  if (pending || failed) {
    if (!navigation) return pending ? <p role="status">Loading direct conversations…</p> : error;
    return <ChatWorkspaceLayout navigation={navigation} sidebar={
      pending ? <ChatState title="Loading direct conversations…" busy /> : error
    }><ChatState title={pending ? "Loading conversations…" : "Direct messages unavailable"} busy={pending} /></ChatWorkspaceLayout>;
  }

  const visibleItems = navigation ? items.filter((item) => !revoked.includes(item.id)) : items;
  const term = filter.trim().toLocaleLowerCase();
  const matchingItems = term && navigation ? visibleItems.filter((item) => item.peer.name.toLocaleLowerCase().includes(term)) : visibleItems;
  const list = (
      <nav aria-label="Direct conversations" className={navigation ? "chat-list" : "min-w-0 space-y-4 rounded-xl border border-border p-4"}>
        <div className={navigation ? "chat-inbox-heading" : undefined}>
          <h2 className="font-semibold">{navigation ? "Conversations" : "Direct conversations"}</h2>
          {navigation && <Button ref={newMessage} size="sm" disabled={!writesAvailable} onClick={() => {
            setStartError("");
            setPickerOpen(true);
          }}><MessageSquarePlus aria-hidden="true" /> New Message</Button>}
        </div>
        {!writesAvailable && <p role="status" className="text-sm">Messaging writes are unavailable. The backend needs MongoDB transaction support.</p>}
        {navigation ? <ChatListSearch label="Search chats" value={filter} onChange={setFilter} /> : startForm()}
        {!visibleItems.length && <p className="text-sm text-muted-foreground">No direct conversations yet.</p>}
        {term && visibleItems.length > 0 && !matchingItems.length &&
          <p role="status" className="text-sm text-muted-foreground">No matching chats{inbox.hasNextPage ? " in the loaded conversations" : ""}.</p>}
        {inbox.isRefetchError && <p role="status" className="text-sm">Could not refresh conversations.</p>}
        <ul className="space-y-1">
          {matchingItems.map((item) => (
            <li key={item.id}>
              <Button variant={open?.id === item.id ? "secondary" : "ghost"} aria-pressed={open?.id === item.id}
                onClick={() => { setFocusComposer(false); setSelected(item); }} className={navigation ? "chat-list-item" : "h-auto w-full justify-start px-2 text-left"}>
                <Avatar peer={item.peer} />
                <span className={navigation ? "chat-list-copy" : "min-w-0"}>
                  <span className="block truncate font-semibold">{item.peer.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">{item.preview || "No messages yet"}</span>
                  <time className="block text-xs text-muted-foreground" dateTime={item.lastActivityAt}>{dateLabel(item.lastActivityAt)}</time>
                </span>
              </Button>
            </li>
          ))}
        </ul>
        {inbox.hasNextPage && <Button variant="outline" size="sm" disabled={inbox.isFetching} onClick={() => void inbox.fetchNextPage()}>More conversations</Button>}
      </nav>
  );
  function startForm() {
    return <form onSubmit={(event: FormEvent) => {
      event.preventDefault();
      if (validPeer) void start(peerId.trim());
    }} className="space-y-2">
          <label className="block text-sm font-medium" htmlFor="direct-peer-id">Peer’s StudyConnect user ID</label>
          <input id="direct-peer-id" className="w-full rounded-md border border-input bg-background p-2 text-sm"
            value={peerId} onChange={(event) => setPeerId(event.target.value)} maxLength={24} autoComplete="off" />
          <Button size="sm" type="submit" disabled={!validPeer || !writesAvailable || starting}>Start conversation</Button>
          {startError && <p role="status" className="text-sm">{startError}</p>}
        </form>;
  }
  const conversation = open ? <ConversationView key={open.id} accountId={accountId} conversationId={open.id}
        writesAvailable={writesAvailable} socket={socket} onAccessLost={navigation ? hideRevoked : undefined}
        focusComposer={focusComposer}
        details={navigation ? { name: open.peer.name, context: "Direct message", avatar: <Avatar peer={open.peer} />,
          facts: [{ label: "Posting", value: writesAvailable ? "Allowed" : "Unavailable" }] } : undefined} header={navigation ? undefined :
          <header className="flex items-center gap-3">
            <Avatar peer={open.peer} />
            <h2 className="break-words text-lg font-semibold">{open.peer.name}</h2>
          </header>
        } /> : navigation ? <ChatState title="Select a conversation"><p>Choose a direct message from the sidebar.</p></ChatState>
          : <p className="text-sm text-muted-foreground">Select or start a direct conversation.</p>;
  if (navigation) return <>
    <ChatWorkspaceLayout navigation={navigation} sidebar={list} onBack={open ? () => setSelected(undefined) : undefined}>
      {conversation}
    </ChatWorkspaceLayout>
    {pickerOpen && <StudentPicker accountId={accountId} onSelect={(id, signal) => void start(id, signal)}
      starting={starting} error={startError} onClose={() => {
        setPickerOpen(false);
        setStartError("");
        requestAnimationFrame(() => newMessage.current?.focus());
      }} />}
  </>;
  return (
    <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
      {list}
      <section aria-label="Direct message workspace" className="min-w-0 rounded-xl border border-border p-4">
        {conversation}
      </section>
    </div>
  );
}
