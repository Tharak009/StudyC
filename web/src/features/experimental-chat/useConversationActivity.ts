import { useEffect, useRef, useState } from "react";
import type { Socket } from "socket.io-client";
import { directApi } from "./direct-api";

export function useTyping(conversationId: string, socket: Socket | undefined, active: boolean) {
  const [typing, setTyping] = useState<Map<string, number>>(() => new Map());
  const recentlySent = useRef(0);
  const didStart = useRef(false);
  useEffect(() => {
    setTyping(new Map());
    recentlySent.current = 0;
    didStart.current = false;
    if (!socket || !active) return;
    const onTyping = (event: { conversationId: string; userId: string; active: boolean; expiresAt: number }) => {
      if (event.conversationId !== conversationId) return;
      setTyping((previous) => {
        const next = new Map(previous);
        if (event.active) next.set(event.userId, Math.min(event.expiresAt, Date.now() + 4_000));
        else next.delete(event.userId);
        return next;
      });
    };
    socket.on("typing:changed", onTyping);
    const timer = window.setInterval(() => {
      const now = Date.now();
      setTyping((previous) => {
        if ([...previous.values()].every((end) => end > now)) return previous;
        return new Map([...previous].filter(([, end]) => end > now));
      });
    }, 500);
    return () => {
      socket.off("typing:changed", onTyping);
      window.clearInterval(timer);
    };
  }, [active, conversationId, socket]);

  function sendTyping(text: string) {
    if (!socket?.connected || !active) return;
    if (!text.trim()) {
      if (didStart.current) socket.emit("typing:stop", { conversationId });
      didStart.current = false;
      recentlySent.current = 0;
    } else if (Date.now() - recentlySent.current >= 1_500) {
      socket.emit("typing:start", { conversationId });
      didStart.current = true;
      recentlySent.current = Date.now();
    }
  }
  return { someoneTyping: typing.size > 0 && active, typingIds: active ? [...typing.keys()] : [], sendTyping };
}

export function useVisibleReadPosition(conversationId: string, list: HTMLElement | null, targets: string, current: number,
  onSaved: (sequence: number) => void) {
  useEffect(() => {
    if (!list || typeof IntersectionObserver === "undefined") return;
    const controller = new AbortController();
    const visible = new Set<Element>();
    let pending = false;
    let acknowledged = current;
    let timer: number | undefined;
    const choose = () => {
      window.clearTimeout(timer);
      if (pending || document.visibilityState !== "visible" || !document.hasFocus()) return;
      const last = [...visible].map((node) => ({
        id: (node as HTMLElement).dataset.readId, sequence: Number((node as HTMLElement).dataset.sequence)
      })).sort((a, b) => b.sequence - a.sequence)[0];
      if (!last?.id || last.sequence <= acknowledged) return;
      const id = last.id;
      timer = window.setTimeout(() => {
        if (document.visibilityState !== "visible" || !document.hasFocus()) return;
        pending = true;
        void directApi.markRead(conversationId, id, controller.signal).then((result) => {
          if (controller.signal.aborted) return;
          acknowledged = result.lastReadSequence;
          onSaved(acknowledged);
        }).catch(() => {}).finally(() => { pending = false; });
      }, 700);
    };
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRatio >= 0.5) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      choose();
    }, { root: list, threshold: 0.5 });
    list.querySelectorAll("[data-read-id]").forEach((node) => observer.observe(node));
    window.addEventListener("focus", choose);
    window.addEventListener("online", choose);
    document.addEventListener("visibilitychange", choose);
    return () => {
      controller.abort();
      observer.disconnect();
      window.clearTimeout(timer);
      window.removeEventListener("focus", choose);
      window.removeEventListener("online", choose);
      document.removeEventListener("visibilitychange", choose);
    };
  }, [conversationId, list, targets, current, onSaved]);
}
