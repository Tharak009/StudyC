import { useCallback, useEffect, useRef, useState } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import type { Socket } from "socket.io-client";
import { directApi, directErrorCode, directKeys, isDirectDenied, type DirectMessage, type ReadState } from "./direct-api";
import { experimentalKeys } from "./community-api";

export function mergeMessages(...batches: DirectMessage[][]) {
  const messages = new Map<string, DirectMessage>();
  for (const batch of batches) {
    for (const message of batch) {
      const previous = messages.get(message.id);
      if (previous?.deletedAt && !message.deletedAt) continue;
      if ((previous?.revision ?? 0) <= message.revision) {
        messages.set(message.id, { ...previous, ...message, ...(message.deletedAt && { text: "", attachments: [] }) });
      }
    }
  }
  return [...messages.values()].sort((a, b) => a.sequence - b.sequence);
}

export function useDirectHistory(accountId: string, conversationId: string, socket?: Socket, group = false) {
  const [live, setLive] = useState<DirectMessage[]>([]);
  const [revoked, setRevoked] = useState(false);
  const [syncError, setSyncError] = useState(false);
  const [readState, setReadState] = useState<ReadState>();
  const pull = useRef<(manual?: boolean) => void>(() => {});
  const didResnapshot = useRef(false);
  const [snapshot, setSnapshot] = useState(0);
  const queryClient = useQueryClient();
  const historyKey = [...directKeys(accountId), "history", conversationId] as const;
  const history = useInfiniteQuery({
    queryKey: historyKey,
    queryFn: ({ signal, pageParam }) => directApi.history(conversationId, signal, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    enabled: !revoked
  });
  const initialPage = history.data?.pages[0];
  const start = initialPage?.mutationCursor ?? initialPage?.syncCursor;
  const denied = revoked || isDirectDenied(history.error);
  const revoke = useCallback(() => {
    setRevoked(true);
    setLive([]);
    for (const view of ["history", "thread", "original"]) {
      queryClient.removeQueries({ queryKey: [...directKeys(accountId), view, conversationId] });
    }
    setReadState(undefined);
    void queryClient.invalidateQueries({ queryKey: group ? experimentalKeys(accountId) : [...directKeys(accountId), "inbox"] });
  }, [accountId, conversationId, group, queryClient]);
  const accept = useCallback((message: DirectMessage) => {
    setLive((items) => mergeMessages(items, [message]));
  }, []);

  useEffect(() => {
    if (!start || denied) return;
    const controller = new AbortController();
    let cursor = start;
    let busy = false;
    let requested = false;
    let failures = 0;
    let retryAt = 0;
    let timer: number | undefined;

    function wake() { void sync(); }

    function schedule(delay: number) {
      window.clearTimeout(timer);
      timer = window.setTimeout(wake, delay);
    }

    async function sync(manual = false) {
      if (controller.signal.aborted) return;
      if (manual) didResnapshot.current = false;
      if (busy) {
        requested = true;
        return;
      }
      const remainingDelay = retryAt - Date.now();
      if (remainingDelay > 0) return;
      window.clearTimeout(timer);
      busy = true;
      requested = false;
      let changed = false;
      let hasMore = false;
      try {
        for (let page = 0; page < 4; page++) {
          const result = await directApi.changes(conversationId, controller.signal, cursor);
          if (controller.signal.aborted) return;
          if (result.hasMore && result.syncCursor === cursor) throw new Error("Recovery cursor did not advance");
          cursor = result.syncCursor;
          hasMore = result.hasMore;
          if (result.readState) setReadState(result.readState);
          if (result.items.length) {
            changed = true;
            setLive((items) => mergeMessages(items, result.items));
          }
          if (!result.hasMore) break;
        }
        failures = 0;
        retryAt = 0;
        didResnapshot.current = false;
        setSyncError(false);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isDirectDenied(error)) {
          controller.abort();
          revoke();
        } else if (!didResnapshot.current && (directErrorCode(error) === "CHAT_RESYNC_REQUIRED" ||
          (isAxiosError(error) && error.response?.status === 422))) {
          didResnapshot.current = true;
          controller.abort();
          setLive([]);
          setReadState(undefined);
          void queryClient.resetQueries({ queryKey: [...directKeys(accountId), "thread", conversationId] });
          void queryClient.resetQueries({ queryKey: [...directKeys(accountId), "original", conversationId] });
          setSnapshot((current) => current + 1);
          void queryClient.resetQueries({ queryKey: [...directKeys(accountId), "history", conversationId], exact: true });
        } else {
          const rateLimited = isAxiosError(error) && error.response?.status === 429;
          const delay = rateLimited ? 60_000 : Math.min(2_000 * 2 ** Math.min(failures++, 4), 30_000);
          retryAt = Date.now() + delay;
          setSyncError(true);
        }
      } finally {
        busy = false;
        if (!controller.signal.aborted) {
          if (changed && !group) void queryClient.invalidateQueries({ queryKey: [...directKeys(accountId), "inbox"] });
          const delay = retryAt > Date.now() ? retryAt - Date.now() : (requested || hasMore ? 250 : 5_000);
          schedule(delay);
        }
      }
    }

    pull.current = (manual) => { void sync(manual); };
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    wake();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
      pull.current = () => {};
    };
  }, [accountId, conversationId, denied, group, queryClient, revoke, snapshot, start]);

  const ready = Boolean(start);
  useEffect(() => {
    if (!socket || !ready || denied) return;
    const target = { conversationId };
    let current = true;
    const changed = (hint: { conversationId: string }) => {
      if (hint.conversationId === conversationId) pull.current();
    };
    const accessRevoked = (hint: { conversationId: string }) => {
      if (hint.conversationId === conversationId) revoke();
    };
    socket.on("conversation:changed", changed);
    socket.on("conversation:accessRevoked", accessRevoked);
    let subscription = 0;
    const subscribe = () => {
      const attempt = ++subscription;
      void socket.timeout(5_000).emitWithAck("conversation:subscribe", target)
      .then((result: { ok: boolean; code?: string }) => {
        if (!current || !socket.connected || attempt !== subscription) return;
        if (!result.ok && result.code === "ACCESS_DENIED") revoke();
        else pull.current();
      }).catch(() => { if (current && socket.connected && attempt === subscription) pull.current(); });
    };
    socket.on("connect", subscribe);
    if (socket.connected) subscribe();
    return () => {
      current = false;
      socket.off("conversation:changed", changed);
      socket.off("conversation:accessRevoked", accessRevoked);
      socket.off("connect", subscribe);
      if (socket.connected) socket.emit("conversation:unsubscribe", target);
    };
  }, [conversationId, denied, ready, revoke, socket]);

  const loaded = history.data?.pages.flatMap((page) => page.items) ?? [];
  const loadedIds = new Set(loaded.map((item) => item.id));
  const snapshotSequence = Number(initialPage?.syncCursor.split(".").at(-1)) || 0;
  const all = denied ? [] : mergeMessages(loaded, live);
  const messages = all.filter((item) => !item.threadRootId && (loadedIds.has(item.id) || item.sequence > snapshotSequence));
  return { history, messages, all, live, denied, revoke, accept, syncError, readState: readState ?? initialPage?.readState,
    retrySync: (manual = false) => pull.current(manual) };
}
