import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Socket } from "socket.io-client";
import { Button } from "../../components/ui/button";
import { DIRECT_TEXT_LIMIT, directApi, directErrorCode, directKeys, isDirectDenied, type DirectDraft, type DirectMessage } from "./direct-api";
import { mergeMessages, useDirectHistory } from "./useDirectHistory";
import { messageDay, sameMessageDay, sendError, useRequestLifetime } from "./conversation-ui";
import { ConversationMessage } from "./ConversationMessage";
import { useTyping, useVisibleReadPosition } from "./useConversationActivity";
import { AttachmentComposer } from "./AttachmentComposer";
import { MessageAttachments } from "./MessageAttachments";
import { VoiceRecorder } from "./VoiceRecorder";
import { useAttachmentDrafts } from "./useAttachmentDrafts";
import { MAX_CHAT_FILES } from "./attachment-api";
import { ChatDrafts } from "./chat-drafts";
import { ChatConversationFrame, ChatState, type ChatDetails } from "./ChatWorkspaceLayout";

type PendingMessage = DirectDraft & { state: "Sending" | "Failed"; error?: string; staleAttachments?: boolean };

export function Avatar({ peer }: { peer: { name: string; avatar?: string } }) {
  return peer.avatar
    ? <img src={peer.avatar} alt="" referrerPolicy="no-referrer" className="h-9 w-9 shrink-0 rounded-full object-cover" />
    : <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-secondary text-secondary-foreground">{peer.name.slice(0, 1).toUpperCase()}</span>;
}

export function ConversationView({ accountId, conversationId, writesAvailable, socket, group, header, details, onAccessLost, focusComposer, draftKey = conversationId }: {
  accountId: string;
  conversationId: string;
  group?: { canPost: boolean; canModerate?: boolean; refreshAccess: () => void };
  header?: ReactNode;
  details?: ChatDetails;
  onAccessLost?: (id: string) => void;
  focusComposer?: boolean;
  draftKey?: string;
  writesAvailable: boolean;
  socket?: Socket;
}) {
  const professional = Boolean(details);
  const { history, messages, all, live, denied, revoke, accept, syncError, retrySync, readState } =
    useDirectHistory(accountId, conversationId, socket, Boolean(group));
  const draftCache = useContext(ChatDrafts);
  const [drafts, setDrafts] = useState<Record<string, string>>(() => draftCache?.get(draftKey) ?? {});
  function rememberDraft(key: string, value: string) {
    if (!draftCache) return;
    const current = draftCache.get(draftKey) ?? {};
    const next = value ? { ...current, [key]: value } : without(current, key);
    if (!Object.keys(next).length) draftCache.delete(draftKey);
    else {
      // Bound retained conversations and thread drafts for a long-lived chat tab.
      draftCache.delete(draftKey);
      draftCache.set(draftKey, Object.fromEntries(Object.entries(next).slice(-30)));
      if (draftCache.size > 30) draftCache.delete(draftCache.keys().next().value!);
    }
  }
  const [pendingMessages, setPendingMessages] = useState<Record<string, PendingMessage>>({});
  const [replyIds, setReplyIds] = useState<Record<string, string>>({});
  const [threadId, setThreadId] = useState<string>();
  const [originalId, setOriginalId] = useState<string>();
  const [list, setList] = useState<HTMLElement | null>(null);
  const [markedRead, setMarkedRead] = useState(0);
  const sending = useRef(false);
  const lifetime = useRequestLifetime();
  const queryClient = useQueryClient();
  const thread = useInfiniteQuery({
    queryKey: [...directKeys(accountId), "thread", conversationId, threadId],
    queryFn: ({ signal, pageParam }) => directApi.thread(conversationId, threadId!, signal, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: Boolean(threadId) && !denied,
    retry: false,
    gcTime: 0
  });
  const original = useQuery({
    queryKey: [...directKeys(accountId), "original", conversationId, originalId],
    queryFn: ({ signal }) => directApi.message(conversationId, originalId!, signal),
    enabled: Boolean(originalId) && !denied,
    retry: false,
    gcTime: 0
  });
  const typing = useTyping(conversationId, socket, !denied && history.isSuccess);
  const ownRead = Math.max(markedRead, readState?.own ?? 0);
  const saveRead = useCallback((sequence: number) => setMarkedRead((old) => Math.max(old, sequence)), []);
  useVisibleReadPosition(conversationId, denied || threadId || !writesAvailable ? null : list,
    messages.filter((row) => row.senderId !== accountId && !row.deletedAt).map((row) => row.id).join(","), ownRead, saveRead);
  const canSend = writesAvailable && (group?.canPost ?? true);
  const composerKey = threadId ?? "timeline";
  const files = useAttachmentDrafts(conversationId, composerKey, !denied && canSend);
  const { forget } = files;
  const attachmentIds = files.items.flatMap((row) => row.attachment ? [row.attachment.id] : []);
  const filesReady = attachmentIds.length === files.items.length;
  const replyId = replyIds[composerKey];
  const draft = drafts[composerKey] ?? "";
  const pending = pendingMessages[composerKey];
  const isSending = Object.values(pendingMessages).some((message) => message.state === "Sending");
  const text = draft.trim();
  const reconciled = Boolean(pending && all.some((item) => item.clientMessageId === pending.clientMessageId));
  const threadPages = thread.data?.pages ?? [];
  const threadLoaded = threadPages.flatMap((page) => page.items);
  const threadLoadedIds = new Set(threadLoaded.map((item) => item.id));
  const threadSnapshotSequence = threadPages[0]?.lastSequence ?? 0;
  const threadItems = mergeMessages(threadLoaded, live.filter((row) => row.threadRootId === threadId
    && (threadLoadedIds.has(row.id) || row.sequence > threadSnapshotSequence)));
  const byId = new Map(mergeMessages(threadItems, threadPages[0]?.root ? [threadPages[0].root] : [],
    original.data ? [original.data] : [], all).map((row) => [row.id, row]));
  const reply = replyId ? byId.get(replyId) : undefined;
  const peerName = group ? undefined : details?.name;
  const replySender = reply && !reply.deletedAt
    ? reply.senderId === accountId ? "you" : reply.sender?.name ?? peerName
    : undefined;
  const replyText = reply?.deletedAt ? "This message was deleted."
    : reply?.text.slice(0, 100) || (reply?.attachments?.length ? "Attachment" : "Original message");
  const typingId = typing.typingIds.length === 1 ? typing.typingIds[0] : undefined;
  const typingName = professional && group && typingId
    ? all.find((item) => item.senderId === typingId && item.sender?.name)?.sender?.name : undefined;
  const root = threadId ? byId.get(threadId) : undefined;
  const originalMessage = originalId ? byId.get(originalId) : undefined;

  async function mutate(action: (signal: AbortSignal) => Promise<DirectMessage | void>) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || denied) return;
    try {
      const message = await action(signal);
      if (signal.aborted) return;
      if (message) accept(message);
      retrySync();
      if (!group) void queryClient.invalidateQueries({ queryKey: [...directKeys(accountId), "inbox"] });
    } catch (error) {
      if (signal.aborted) return;
      if (directErrorCode(error) === "GROUP_READ_ONLY") group?.refreshAccess();
      else if ([401, 403].includes((error as { response?: { status?: number } })?.response?.status ?? 0)
        && directErrorCode(error) !== "CHAT_MESSAGE_PERMISSION_DENIED") retrySync();
      if (directErrorCode(error) === "CHAT_REVISION_CONFLICT") retrySync();
      throw error;
    }
  }

  function showParent(id: string) {
    if (professional && threadId === id) {
      const parent = document.getElementById(`experimental-message-${id}-thread-parent`);
      parent?.focus();
      parent?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    const node = document.getElementById(`experimental-message-${id}`);
    if (node?.getClientRects().length || (node && !professional)) {
      node.focus();
      node.scrollIntoView?.({ block: "nearest" });
    } else setOriginalId(id);
  }

  function renderMessage(item: DirectMessage, previous?: DirectMessage, threadParent = false) {
    const sameDay = previous && sameMessageDay(item.createdAt, previous.createdAt);
    const elapsed = previous ? Date.parse(item.createdAt) - Date.parse(previous.createdAt) : 0;
    const grouped = Boolean(professional && sameDay && previous?.senderId === item.senderId
      && !previous.deletedAt && !item.deletedAt && elapsed >= 0 && elapsed < 300_000);
    const date = professional && !sameDay ? messageDay(item.createdAt) : undefined;
    const own = item.senderId === accountId;
    return <ConversationMessage key={item.id} item={item} professional={professional} grouped={grouped} date={date} threadParent={threadParent} peerName={peerName} accountId={accountId} group={Boolean(group)}
      canSend={canSend} canDelete={writesAvailable && (own || group?.canModerate === true)}
      read={!group && !item.threadRootId && (readState?.peer ?? 0) >= item.sequence} readHere={!own && ownRead === item.sequence}
      parent={item.replyToMessageId ? byId.get(item.replyToMessageId) : undefined}
      onReply={() => {
        const key = threadId && (item.id === threadId || item.threadRootId === threadId) ? threadId : "timeline";
        if (threadId && key === "timeline") openThread();
        setReplyIds((entries) => ({ ...entries, [key]: item.id }));
        if (professional && threadId === (key === "timeline" ? undefined : key)) composer.current?.focus({ preventScroll: true });
      }} onThread={!threadParent && !item.threadRootId ? () => openThread(item.id) : undefined}
      onParent={showParent} edit={(text, revision) =>
        mutate((signal) => directApi.edit(conversationId, item.id, text, revision, signal))}
      remove={() => mutate((signal) => directApi.remove(conversationId, item.id, signal))}
      react={(emoji, active) => mutate((signal) => directApi.react(conversationId, item.id, emoji, active, signal))} />;
  }

  function openThread(id?: string) {
    typing.sendTyping("");
    if (professional && id && !threadId) {
      const row = document.getElementById(`experimental-message-${id}`);
      threadTrigger.current = row?.querySelector<HTMLButtonElement>("[data-thread-trigger]") ?? null;
    }
    if (professional && !id) window.requestAnimationFrame(() => threadTrigger.current?.focus({ preventScroll: true }));
    if (professional) setOriginalId(undefined);
    setThreadId(id);
  }

  async function send(message: DirectDraft) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || denied || !canSend || sending.current) return;
    sending.current = true;
    typing.sendTyping("");
    const key = message.threadRootId ?? "timeline";
    const updatePending = (pending: PendingMessage) => setPendingMessages((items) => ({ ...items, [key]: pending }));
    rememberDraft(key, "");
    updatePending({ ...message, state: "Sending" });
    try {
      let saved: DirectMessage;
      if (socket?.connected) {
        const response = await socket.timeout(8_000).emitWithAck("message:send", { conversationId: conversationId, ...message }) as
          { ok: true; message: DirectMessage } | { ok: false; code: string };
        if (!response.ok) throw { code: response.code };
        saved = response.message;
      } else {
        saved = await directApi.send(conversationId, message, signal);
      }
      if (signal.aborted) return;
      accept(saved);
      forget(key, message.attachmentIds);
      setDrafts((entries) => clearSavedDraft(entries, key, message.text));
      setReplyIds((entries) => entries[key] === message.replyToMessageId ? without(entries, key) : entries);
      setPendingMessages((items) => without(items, key));
      if (!group) void queryClient.invalidateQueries({ queryKey: [...directKeys(accountId), "inbox"] });
      retrySync();
    } catch (error) {
      if (signal.aborted) return;
      const code = directErrorCode(error);
      if (code === "ACADEMIC_POLICY_BLOCKED" || code === "ACADEMIC_POLICY_UNAVAILABLE") rememberDraft(key, message.text);
      if (code === "GROUP_READ_ONLY") {
        group?.refreshAccess();
        updatePending({ ...message, state: "Failed", error: sendError(error) });
      } else if (code === "ATTACHMENT_UNAVAILABLE" && message.attachmentIds) {
        files.restage(key, message.attachmentIds);
        updatePending({ ...message, state: "Failed", error: sendError(error), staleAttachments: true });
        retrySync();
      } else if (code !== "CHAT_MESSAGE_UNAVAILABLE" && (isDirectDenied(error) || code === "ACCESS_DENIED")) revoke();
      else {
        updatePending({ ...message, state: "Failed", error: sendError(error) });
        retrySync();
      }
    } finally {
      sending.current = false;
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if ((!text && !attachmentIds.length) || !filesReady || draft.length > DIRECT_TEXT_LIMIT || sending.current
      || reconciled || (threadId && !thread.data)) return;
    const sameDraft = pending?.text === text && pending.replyToMessageId === replyId && pending.threadRootId === threadId
      && (pending.attachmentIds ?? []).join(",") === attachmentIds.join(",");
    void send({ clientMessageId: sameDraft ? pending.clientMessageId : crypto.randomUUID(),
      text, replyToMessageId: replyId, threadRootId: threadId, ...(attachmentIds.length > 0 && { attachmentIds }) });
  }

  // Recovery can confirm a send whose acknowledgement timed out.
  useEffect(() => {
    if (!reconciled || !pending) return;
    forget(composerKey, pending.attachmentIds);
    setDrafts((entries) => clearSavedDraft(entries, composerKey, pending.text));
    setReplyIds((entries) => entries[composerKey] === pending.replyToMessageId ? without(entries, composerKey) : entries);
    setPendingMessages((items) => without(items, composerKey));
  }, [composerKey, forget, pending, reconciled]);

  useEffect(() => {
    if (denied) {
      draftCache?.delete(draftKey);
      onAccessLost?.(conversationId);
    }
  }, [conversationId, denied, draftCache, draftKey, onAccessLost]);
  const threadTrigger = useRef<HTMLElement>(null);
  const threadClose = useRef<HTMLButtonElement>(null);
  const originalClose = useRef<HTMLButtonElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const canFocusComposer = focusComposer && history.isSuccess && !denied;
  useEffect(() => {
    if (canFocusComposer && window.matchMedia?.("(min-width: 768px)").matches) composer.current?.focus({ preventScroll: true });
  }, [canFocusComposer, conversationId]);
  useEffect(() => {
    if (professional && threadId) threadClose.current?.focus({ preventScroll: true });
  }, [professional, threadId]);

  useEffect(() => {
    if (professional && originalId) originalClose.current?.focus();
  }, [originalId, professional]);

  const nearLatest = useRef(true);
  const [showLatest, setShowLatest] = useState(false);
  const pendingAnchor = useRef<{ id: string; offset: number } | undefined>(undefined);
  function updateScroll() {
    if (!list) return;
    const isNear = list.scrollHeight - list.clientHeight - list.scrollTop < 96;
    nearLatest.current = isNear;
    setShowLatest(!isNear);
  }
  function jumpToLatest() {
    if (!list) return;
    list.scrollTop = list.scrollHeight;
    nearLatest.current = true;
    setShowLatest(false);
  }
  function olderMessages() {
    if (professional && list) {
      const top = list.getBoundingClientRect().top;
      const first = Array.from(list.querySelectorAll<HTMLElement>(".chat-message-row"))
        .find((row) => row.getBoundingClientRect().bottom > top);
      if (first) pendingAnchor.current = { id: first.id, offset: first.getBoundingClientRect().top - top };
    }
    void history.fetchNextPage();
  }
  const firstId = messages[0]?.id;
  const lastId = messages.at(-1)?.id;
  const timelinePending = pendingMessages.timeline;
  useLayoutEffect(() => {
    if (!professional || !list?.clientHeight || history.isFetchingNextPage) return;
    const anchor = pendingAnchor.current;
    pendingAnchor.current = undefined;
    if (anchor) {
      const row = document.getElementById(anchor.id);
      if (row && list.contains(row)) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.offset;
    } else if (nearLatest.current) list.scrollTop = list.scrollHeight;
  }, [firstId, lastId, history.isFetchingNextPage, list, professional, threadId, timelinePending]);

  if (denied) return details ? <ChatState title="Conversation unavailable"><p>This conversation is no longer available to your account.</p></ChatState>
    : <p role="status">This conversation is no longer available to your account.</p>;
  if (history.isPending) return details ? <ChatState title="Loading message history…" busy /> : <p role="status">Loading message history…</p>;
  if (history.isError && !history.data) return (
    details ? <ChatState title="Could not load message history."><Button variant="outline" onClick={() => void history.refetch()}>Retry history</Button></ChatState>
      : <div role="status" className="space-y-2">
        <p>Could not load message history.</p>
        <Button variant="outline" onClick={() => void history.refetch()}>Retry history</Button>
      </div>
  );

  const supplementalMessages = (<>
      {originalId && (
        <aside aria-label="Original message" className="space-y-2 rounded-xl border border-border p-3">
          <Button ref={originalClose} variant="outline" size="sm" onClick={() => setOriginalId(undefined)}>Close original</Button>
          <p className="whitespace-pre-wrap break-words text-sm">{original.isError ? "Original message is unavailable." :
            originalMessage?.deletedAt ? "This message was deleted." : originalMessage?.text ?? "Loading original…"}</p>
          {!original.isError && !originalMessage?.deletedAt &&
            <MessageAttachments conversationId={conversationId} attachments={originalMessage?.attachments} />}
        </aside>
      )}
      {pending && !reconciled && pending.threadRootId === threadId && (
          <div className="ml-auto max-w-[85%] rounded-xl bg-secondary p-3" aria-live="polite">
            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{pending.text || "Attachment message"}</p>
            <p className="text-sm">{pending.state}</p>
            {pending.error && <p className="text-xs text-muted-foreground">{pending.error}</p>}
            {pending.state === "Failed" && !pending.staleAttachments && (
              <Button size="sm" variant="outline" disabled={!canSend || isSending} onClick={() => void send(pendingDraft(pending))}>Retry message</Button>
            )}
          </div>
      )}
  </>);
  const threadPanel = threadId && (
        <section aria-label="Message thread" className={professional ? "chat-thread" : "space-y-3 rounded-xl border border-border p-3"}>
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-semibold">Thread{root?.threadReplyCount ? ` · ${root.threadReplyCount} replies` : ""}</h3>
            <Button type="button" variant="outline" size="sm" ref={threadClose} onClick={() => openThread()}>Close thread</Button>
          </div>
          <div className={professional ? "chat-thread-history" : "contents"}>
          {thread.isPending ? <p role="status">Loading thread…</p> : thread.isError && !thread.data ? (
            <p role="status">Could not open thread. <Button type="button" variant="link" onClick={() => void thread.refetch()}>Retry thread</Button></p>
          ) : <>
            {professional && root ? <ol aria-label="Thread parent" className="chat-messages">
              {renderMessage(root, undefined, true)}
            </ol> : <p className="whitespace-pre-wrap break-words border-l-2 border-border pl-2 text-sm">
              {root?.deletedAt ? "This message was deleted." : root?.text || (root?.attachments?.length ? "Attachment" : "")}
            </p>}
            {thread.hasNextPage && <Button variant="outline" size="sm" onClick={() => void thread.fetchNextPage()} disabled={thread.isFetchingNextPage}>Older thread replies</Button>}
            {thread.isFetchNextPageError && <p role="status">Could not load older replies.</p>}
            <ol aria-label="Thread replies" className={professional ? "chat-messages" : "max-h-72 space-y-3 overflow-y-auto"}>{threadItems.map((item, index) => renderMessage(item, threadItems[index - 1]))}</ol>
            {!threadItems.length && <p className="text-sm text-muted-foreground">No thread replies yet.</p>}
          </>}
          {professional && supplementalMessages}
          </div>
        </section>
      );

  const content = (
    <div className={details ? "chat-conversation" : "min-w-0 space-y-4"} data-thread-open={professional && Boolean(threadId)}
      onKeyDown={(event) => {
        if (professional && threadId && event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          openThread();
        }
      }}>
      {header}
      <div className={details ? "chat-timeline" : "contents"} ref={details ? setList : undefined} onScroll={details ? updateScroll : undefined}>
      {history.hasNextPage && <Button variant="outline" size="sm" disabled={history.isFetchingNextPage} onClick={olderMessages}>Older messages</Button>}
      {history.isFetchNextPageError && <p role="status">Could not load older messages.</p>}
      {syncError && <p role="status" className="text-sm">Could not sync messages. <Button variant="link" onClick={() => retrySync(true)}>Retry sync</Button></p>}
      <ol ref={details ? undefined : setList} aria-label="Messages" className={details ? "chat-messages" : "max-h-[32rem] space-y-3 overflow-y-auto"}>
        {messages.map((item, index) => renderMessage(item, messages[index - 1]))}
      </ol>
      {!messages.length && !pending && (details ? <ChatState title="No messages yet." /> : <p className="text-sm text-muted-foreground">No messages yet.</p>)}
      {!professional && threadPanel}
      {(!professional || !threadId) && supplementalMessages}
      </div>
      {professional && showLatest && <div className="chat-jump-latest"><Button variant="outline" size="sm" onClick={jumpToLatest}>Jump to latest</Button></div>}
      {professional && threadPanel}
      <div className={details ? "chat-composer" : "contents"}>
      {typing.someoneTyping && <p role="status" className="text-xs text-muted-foreground">{typingName ? `${typingName} is typing…` : "Someone is typing…"}</p>}
      {group && !group.canPost ? <p className="text-sm text-muted-foreground">You can read messages, but your membership is read-only.</p> : <form onSubmit={submit} className="space-y-2 border-t border-border pt-4">
        {replyId && <div className={professional ? "chat-composer-reply" : "flex flex-wrap items-center gap-2 text-sm"}>
          <div className="min-w-0">
            {professional ? <>
              <strong>Replying{replySender ? ` to ${replySender}` : ""}</strong>
              <p>{replyText}</p>
            </> : <p>Replying to {reply?.deletedAt ? "a deleted message" : reply?.text.slice(0, 100) || "a message"}</p>}
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => {
            setReplyIds((entries) => without(entries, composerKey));
            if (professional) composer.current?.focus({ preventScroll: true });
          }}>Cancel reply</Button>
        </div>}
        <label className="block text-sm font-medium" htmlFor="direct-message-draft">{threadId ? "Thread reply" : "Message"}</label>
        <textarea ref={composer} id="direct-message-draft" value={draft} maxLength={DIRECT_TEXT_LIMIT} rows={3}
          disabled={!writesAvailable || isSending || Boolean(threadId && !thread.data)}
          onChange={(event) => {
            const value = event.target.value;
            rememberDraft(composerKey, value);
            setDrafts((entries) => ({ ...entries, [composerKey]: value }));
            if (!threadId) typing.sendTyping(value);
          }}
          onBlur={() => typing.sendTyping("")}
          onKeyDown={(event) => {
            if (group && event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          className="w-full rounded-md border border-input bg-background p-2 text-sm" />
        <div className={details ? "chat-composer-tools" : "contents"}>
          <AttachmentComposer {...files} disabled={!canSend || isSending || Boolean(threadId && !thread.data)} />
          <VoiceRecorder key={composerKey} add={files.add}
            disabled={!canSend || isSending || files.items.length >= MAX_CHAT_FILES || Boolean(threadId && !thread.data)} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">{draft.length}/{DIRECT_TEXT_LIMIT}</p>
          <Button type="submit" disabled={!writesAvailable || (!text && !attachmentIds.length) || !filesReady
            || isSending || Boolean(threadId && !thread.data)}>Send</Button>
        </div>
      </form>}
      </div>
    </div>
  );
  return details ? <ChatConversationFrame details={details}>{content}</ChatConversationFrame> : content;
}

function pendingDraft({ clientMessageId, text, replyToMessageId, threadRootId, attachmentIds }: DirectDraft): DirectDraft {
  return { clientMessageId, text, replyToMessageId, threadRootId, ...(attachmentIds?.length && { attachmentIds }) };
}

function without<T>(items: Record<string, T>, key: string) {
  const remaining = { ...items };
  delete remaining[key];
  return remaining;
}

function clearSavedDraft(drafts: Record<string, string>, key: string, savedText: string) {
  return drafts[key]?.trim() === savedText ? without(drafts, key) : drafts;
}
