import type { Namespace, Socket } from "socket.io";
import mongoose from "mongoose";
import { ApiError } from "../../utils/api-error.js";
import { directSendEvent, directTarget } from "./direct-contracts.js";
import { directOperation, type DirectService } from "./direct-service.js";
import { consumeExperimentalSocketWrite } from "./rate-limits.js";
import { adjustChatGauge, countChatEvent, timeChatOperation } from "./diagnostics.js";

const roomFor = (id: string, type: "DIRECT" | "GROUP") =>
  `exp-chat:${type === "DIRECT" ? "direct" : "group-conversation"}:${id}`;
type SessionCheck = () => Promise<boolean>;
type Ack = (result: { ok: true; message?: unknown } | { ok: false; code: string }) => void;

function acknowledge(callback: unknown): Ack {
  return typeof callback === "function" ? callback as Ack : () => {};
}

function errorCode(error: unknown) {
  if (!(error instanceof ApiError)) return "DIRECT_STORAGE_UNAVAILABLE";
  return error.code === "EXPERIMENTAL_ACCESS_DENIED" ? "ACCESS_DENIED" : error.code;
}

const publishers = new WeakMap<Namespace, (conversationId: string, sequence: number) => Promise<void>>();
const recentHints = new WeakMap<Namespace, Map<string, number>>();
const HINT_DEDUPE_MS = 5_000;
const MAX_HINT_KEYS = 5_000;

function rememberHint(namespace: Namespace, conversationId: string, sequence: number) {
  const now = Date.now();
  const seen = recentHints.get(namespace) ?? new Map<string, number>();
  recentHints.set(namespace, seen);
  for (const [key, expiry] of seen) {
    if (expiry > now) break;
    seen.delete(key);
  }
  const key = `${conversationId}:${sequence}`;
  if ((seen.get(key) ?? 0) > now) return false;
  seen.set(key, now + HINT_DEDUPE_MS);
  while (seen.size > MAX_HINT_KEYS) seen.delete(seen.keys().next().value!);
  return true;
}

export async function publishDirectChange(namespace: Namespace, conversationId: string, sequence: number) {
  if (!rememberHint(namespace, conversationId, sequence)) return;
  await publishers.get(namespace)?.(conversationId, sequence);
}

/**
 * Relay committed mutation-feed inserts to this process's local sockets.
 * The local publisher rechecks session and current conversation authorization
 * for every recipient; change-stream documents are never sent to clients.
 */
export function startExperimentalChangeRelay(namespace: Namespace) {
  let stopped = false;
  let stream: { close: () => Promise<void> } | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let resumeToken: unknown;
  let connecting = false;

  const schedule = () => {
    if (stopped || retry) return;
    retry = setTimeout(() => { retry = undefined; void connect(); }, 1_000);
    retry.unref();
  };

  async function connect() {
    const db = mongoose.connection.db;
    if (stopped || connecting || !db || mongoose.connection.readyState !== 1) { schedule(); return; }
    connecting = true;
    try {
      const options = resumeToken ? { resumeAfter: resumeToken } : {};
      const currentStream = db.watch([
        { $match: { operationType: "insert", "ns.coll": "experimental_chat_changes" } },
        { $project: { _id: 1, "fullDocument.conversationId": 1, "fullDocument.changeSeq": 1 } }
      ], { ...options, maxAwaitTimeMS: 1_000 });
      stream = currentStream;
      currentStream.on("change", (change) => {
        resumeToken = change._id;
        if (!("fullDocument" in change)) return;
        const row = change.fullDocument as { conversationId?: unknown; changeSeq?: unknown } | undefined;
        if (row?.conversationId && Number.isSafeInteger(row.changeSeq)) {
          void publishDirectChange(namespace, String(row.conversationId), row.changeSeq as number).catch(() => {});
        }
      });
      currentStream.on("error", () => {
        if (stream === currentStream) stream = undefined;
        // A non-resumable error may mean the stored token aged out of the oplog.
        // Start a fresh hint stream; clients recover any missed mutations by cursor.
        resumeToken = undefined;
        void currentStream.close().catch(() => {}).finally(schedule);
      });
      currentStream.on("close", () => {
        if (stream === currentStream) stream = undefined;
        schedule();
      });
    } catch {
      schedule();
    } finally {
      connecting = false;
    }
  }
  void connect();
  return async () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    retry = undefined;
    const current = stream;
    stream = undefined;
    await current?.close().catch(() => {});
  };
}

export function registerDirectSockets(namespace: Namespace, direct: DirectService) {
  const viewers = new Map<string, {
    userId: string;
    isCurrent: SessionCheck;
    selected: () => string | undefined;
  }>();
  const socketsByUser = new Map<string, Set<string>>();

  async function deliverTyping(room: string, sender: Socket, userId: string, conversationId: string,
    active: boolean, expiresAt: number, canEmit: () => boolean) {
    await Promise.all([...(namespace.adapter.rooms.get(room) ?? [])].map(async (id) => {
      const viewer = viewers.get(id);
      const peer = namespace.sockets.get(id);
      if (!viewer || viewer.userId === userId || !peer || peer === sender) return;
      try {
        if (!(await viewer.isCurrent())) return;
        await direct.authorize(viewer.userId, conversationId);
        if (canEmit() && peer.connected && viewer.selected() === conversationId && peer.rooms.has(room)) {
          peer.volatile.emit("typing:changed", { conversationId, userId, active, expiresAt });
        }
      } catch {
        // Typing indicators expire on the receiver even if a hint is lost.
      }
    }));
  }

  async function publish(conversationId: string, sequence: number) {
    if (!viewers.size) return;
    const audience = await direct.hintAudience(conversationId);
    if (!audience) return;
    const room = roomFor(conversationId, audience.type);
    const recipients = audience.type === "GROUP" ? [...(namespace.adapter.rooms.get(room) ?? [])]
      : audience.ids.flatMap((id) => [...(socketsByUser.get(id) ?? [])]);
    await Promise.all(recipients.map(async (socketId) => {
      const viewer = viewers.get(socketId);
      const socket = namespace.sockets.get(socketId);
      if (!viewer || !socket?.connected) return;
      try {
        if (!(await viewer.isCurrent())) return;
        await direct.authorize(viewer.userId, conversationId);
        if (socket.connected) {
          if (viewer.selected() === conversationId && socket.rooms.has(room)) {
            socket.emit("conversation:changed", { conversationId, sequence });
          } else if (audience.type === "DIRECT") socket.emit("inbox:changed");
        }
      } catch {
        // Recovery is durable. An uncertain or revoked recipient gets no hint.
      }
    }));
  }
  publishers.set(namespace, publish);

  return (socket: Socket, userId: string, isCurrent: SessionCheck) => {
    let selected: string | undefined;
    let selectedRoom: string | undefined;
    let queue = Promise.resolve();
    let queued = 0;
    let sends = 0;
    let count = 0;
    let windowEnd = 0;
    let typingTimer: ReturnType<typeof setTimeout> | undefined;
    let typingVersion = 0;
    let lastTyping = 0;
    viewers.set(socket.id, { userId, isCurrent, selected: () => selected });
    const userSockets = socketsByUser.get(userId) ?? new Set<string>();
    userSockets.add(socket.id);
    socketsByUser.set(userId, userSockets);

    function allowEvent() {
      if (Date.now() >= windowEnd) {
        count = 0;
        windowEnd = Date.now() + 10_000;
      }
      return ++count <= 25;
    }

    function stopTypingOnExit(conversationId: string | undefined, room: string | undefined) {
      const wasTyping = typingTimer !== undefined;
      clearTimeout(typingTimer);
      typingTimer = undefined;
      const version = ++typingVersion;
      if (!wasTyping || !conversationId || !room) return;
      void (async () => {
        if (!(await isCurrent())) return;
        await direct.authorizeWrite(userId, conversationId);
        await deliverTyping(room, socket, userId, conversationId, false, Date.now(), () => version === typingVersion);
      })().catch(() => {});
    }

    async function leave() {
      const previous = selectedRoom;
      stopTypingOnExit(selected, previous);
      selected = undefined;
      selectedRoom = undefined;
      if (previous) {
        adjustChatGauge("subscriptions", -1);
        await socket.leave(previous);
      }
    }

    function enqueue(work: () => Promise<void>) {
      queued++;
      queue = queue.then(async () => {
        if (socket.connected) await work();
      }).catch(() => socket.disconnect(false)).then(() => { queued--; });
      return queue;
    }

    function subscription(kind: "subscribe" | "unsubscribe", payload: unknown, callback: unknown) {
      const ack = acknowledge(callback);
      const parsed = directTarget.safeParse(payload);
      if (!parsed.success) return ack({ ok: false, code: "INVALID_DIRECT_INPUT" });
      const { conversationId } = parsed.data;
      if (queued >= 8) {
        countChatEvent("rateLimited");
        if (kind === "unsubscribe") socket.disconnect(false);
        return ack({ ok: false, code: "RATE_LIMITED" });
      }
      if (kind === "subscribe" && !allowEvent()) return ack({ ok: false, code: "RATE_LIMITED" });
      void enqueue(async () => {
        if (kind === "unsubscribe") {
          if (selected === conversationId) await leave();
          ack({ ok: true });
          return;
        }
        await leave();
        let room: string;
        try {
          if (!(await isCurrent())) {
            ack({ ok: false, code: "ACCESS_DENIED" });
            socket.disconnect(false);
            return;
          }
          const access = await direct.authorize(userId, conversationId);
          room = roomFor(conversationId, access.type);
        } catch (error) {
          ack({ ok: false, code: errorCode(error) });
          return;
        }
        if (!socket.connected) return;
        await socket.join(room);
        if (!socket.connected) {
          await socket.leave(room);
          return;
        }
        selected = conversationId;
        selectedRoom = room;
        adjustChatGauge("subscriptions", 1);
        ack({ ok: true });
      });
    }

    socket.on("conversation:subscribe", (payload: unknown, callback: unknown) => subscription("subscribe", payload, callback));
    socket.on("conversation:unsubscribe", (payload: unknown, callback: unknown) => subscription("unsubscribe", payload, callback));
    function typing(active: boolean, payload: unknown, callback: unknown) {
      const ack = acknowledge(callback);
      const parsed = directTarget.safeParse(payload);
      if (!parsed.success) return ack({ ok: false, code: "INVALID_DIRECT_INPUT" });
      const { conversationId } = parsed.data;
      if (selected !== conversationId || !selectedRoom) return ack({ ok: false, code: "ACCESS_DENIED" });
      if (!allowEvent() || (active && Date.now() - lastTyping < 800)) return ack({ ok: false, code: "RATE_LIMITED" });
      if (active) lastTyping = Date.now();
      const version = ++typingVersion;
      const room = selectedRoom;
      const current = () => socket.connected && selected === conversationId && version === typingVersion;
      clearTimeout(typingTimer);
      void (async () => {
        if (!(await isCurrent())) throw new ApiError(403, "Access denied", [], "EXPERIMENTAL_ACCESS_DENIED");
        await direct.authorizeWrite(userId, conversationId);
        if (!current()) return ack({ ok: false, code: "ACCESS_DENIED" });
        const expiresAt = Date.now() + 4_000;
        if (active) {
          typingTimer = setTimeout(() => {
            typingTimer = undefined;
            if (current()) typingVersion++;
          }, 4_000);
        }
        ack({ ok: true });
        await deliverTyping(room, socket, userId, conversationId, active, expiresAt, current);
      })().catch((error: unknown) => ack({ ok: false, code: errorCode(error) }));
    }
    socket.on("typing:start", (payload: unknown, callback: unknown) => typing(true, payload, callback));
    socket.on("typing:stop", (payload: unknown, callback: unknown) => typing(false, payload, callback));
    socket.on("message:send", (payload: unknown, callback: unknown) => {
      const ack = acknowledge(callback);
      if (!allowEvent() || sends >= 2) return ack({ ok: false, code: "RATE_LIMITED" });
      const parsed = directSendEvent.safeParse(payload);
      if (!parsed.success) return ack({ ok: false, code: "INVALID_DIRECT_INPUT" });
      const { conversationId, ...input } = parsed.data;
      sends++;
      void (async () => {
        if (!(await consumeExperimentalSocketWrite(userId))) {
          ack({ ok: false, code: "RATE_LIMITED" });
          return;
        }
        if (!(await isCurrent())) {
          ack({ ok: false, code: "ACCESS_DENIED" });
          socket.disconnect(false);
          return;
        }
        const result = await timeChatOperation("save", () => directOperation(() => direct.send(userId, conversationId, input, isCurrent)));
        ack({ ok: true, message: result.message });
        if (result.created) void publish(conversationId, result.changeSeq).catch(() => {});
      })().catch((error: unknown) => {
        ack({ ok: false, code: errorCode(error) });
      }).finally(() => { sends--; });
    });

    socket.once("disconnect", () => {
      stopTypingOnExit(selected, selectedRoom);
      if (selectedRoom) adjustChatGauge("subscriptions", -1);
      viewers.delete(socket.id);
      userSockets.delete(socket.id);
      if (!userSockets.size) socketsByUser.delete(userId);
      selected = undefined;
      selectedRoom = undefined;
    });

    return async function revalidateDirect() {
      if (!selected) return;
      await enqueue(async () => {
        const conversationId = selected;
        if (!conversationId) return;
        try {
          await direct.authorize(userId, conversationId);
        } catch (error) {
          // A transient storage failure is not evidence that access was revoked. Each protected operation still reauthorizes.
          if (!(error instanceof ApiError) || error.statusCode !== 403) return;
          await leave();
          if (socket.connected) socket.emit("conversation:accessRevoked", { conversationId });
        }
      });
    };
  };
}
